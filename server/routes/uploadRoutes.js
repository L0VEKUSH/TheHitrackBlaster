const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const { pipeline } = require("node:stream/promises");
const { protectAdmin } = require("../middleware/auth");

const defaultUploadDir = path.join(__dirname, "..", "public", "uploads");
const MIME_TYPES_BY_EXTENSION = {
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

// S3 objects remain private. Public image requests are streamed through the
// backend from the uploads/ prefix, so bucket-wide public access is unnecessary.
const createUploadRouter = ({
  env = process.env,
  uploadDir = defaultUploadDir,
  s3Client: injectedS3Client,
  PutObjectCommand: injectedPutObjectCommand,
  HeadObjectCommand: injectedHeadObjectCommand,
  GetObjectCommand: injectedGetObjectCommand,
  authMiddleware = protectAdmin,
} = {}) => {
  const router = express.Router();
  const bucket = String(env.UPLOAD_S3_BUCKET || "").trim();
  const region = String(env.AWS_REGION || "").trim();
  const accessKeyId = String(env.AWS_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = String(env.AWS_SECRET_ACCESS_KEY || "").trim();
  const configuredAcl = String(env.UPLOAD_S3_ACL || "").trim();
  if (configuredAcl) {
    throw new Error("UPLOAD_S3_ACL is unsupported; uploaded images are delivered through the backend.");
  }
  const hasStaticAccessKey = Boolean(accessKeyId);
  const hasStaticSecretKey = Boolean(secretAccessKey);
  const hasS3Intent = Boolean(region || bucket || hasStaticAccessKey || hasStaticSecretKey);

  if (hasS3Intent && (!bucket || !region || hasStaticAccessKey !== hasStaticSecretKey)) {
    throw new Error(
      "Incomplete image storage configuration. Set UPLOAD_S3_BUCKET and AWS_REGION, and set both AWS access keys or neither."
    );
  }

  // With bucket and region configured, AWS SDK's default credential provider
  // supports either an explicit key pair or the host's IAM role.
  const useS3 = Boolean(bucket && region);
  fs.mkdirSync(uploadDir, { recursive: true });

  let s3Client = injectedS3Client;
  let PutObjectCommand = injectedPutObjectCommand;
  let HeadObjectCommand = injectedHeadObjectCommand;
  let GetObjectCommand = injectedGetObjectCommand;

  if (useS3 && (!s3Client || !PutObjectCommand || !HeadObjectCommand || !GetObjectCommand)) {
    try {
      const {
        S3Client,
        PutObjectCommand: POC,
        HeadObjectCommand: HOC,
        GetObjectCommand: GOC,
      } = require("@aws-sdk/client-s3");
      const credentials = hasStaticAccessKey
        ? { accessKeyId, secretAccessKey }
        : undefined;
      s3Client = s3Client || new S3Client({ region, ...(credentials ? { credentials } : {}) });
      PutObjectCommand = PutObjectCommand || POC;
      HeadObjectCommand = HeadObjectCommand || HOC;
      GetObjectCommand = GetObjectCommand || GOC;
      console.log("Image storage: using configured S3-compatible storage");
    } catch {
      throw new Error("S3 image storage is configured but its client could not be initialized.");
    }
  }

  if (useS3 && (!s3Client || !PutObjectCommand || !HeadObjectCommand || !GetObjectCommand)) {
    throw new Error("S3 image storage is configured but required storage commands are unavailable.");
  }

  const memoryStorage = multer.memoryStorage();
  const diskStorage = multer.diskStorage({
    destination: (req, file, cb) => {
      cb(null, uploadDir);
    },
    filename: (req, file, cb) => {
      const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
      cb(null, file.fieldname + "-" + uniqueSuffix + path.extname(file.originalname));
    }
  });

  const upload = multer({
    storage: useS3 ? memoryStorage : diskStorage,
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
    fileFilter: (req, file, cb) => {
      const extension = path.extname(file.originalname).toLowerCase();
      const expectedMimeType = MIME_TYPES_BY_EXTENSION[extension];
      if (expectedMimeType && file.mimetype === expectedMimeType) {
        return cb(null, true);
      }
      const error = new Error("Only images (jpeg, jpg, png, webp) are allowed");
      error.statusCode = 415;
      cb(error);
    }
  });

  router.post("/image", authMiddleware, upload.single("image"), async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ success: false, message: "No file uploaded" });
    }

    // When S3 is configured, never fall back silently to ephemeral local disk.
    if (useS3) {
      if (!s3Client || !PutObjectCommand || !HeadObjectCommand || !GetObjectCommand) {
        return res.status(500).json({ success: false, message: "Media storage is unavailable" });
      }
      try {
        const extension = path.extname(req.file.originalname).toLowerCase();
        const filename = `${Date.now()}-${Math.round(Math.random() * 1e9)}${extension}`;
        const key = `uploads/${filename}`;

        const params = {
          Bucket: bucket,
          Key: key,
          Body: req.file.buffer,
          ContentType: MIME_TYPES_BY_EXTENSION[extension],
        };

        await s3Client.send(new PutObjectCommand(params));
        // A successful write alone does not prove the configured server
        // identity can deliver the object. HEAD requires the same GetObject
        // permission used by the public image delivery route.
        await s3Client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));

        const imageUrl = `${req.protocol}://${req.get("host")}/uploads/${encodeURIComponent(filename)}`;
        return res.json({ success: true, imageUrl });
      } catch (err) {
        console.error("S3 image upload failed:", err?.name || "UnknownError");
        return res.status(502).json({ success: false, message: "Failed to upload image to storage" });
      }
    }

    // Local disk mode (intentional when S3 is not configured)
    if (req.file.buffer && !req.file.path) {
      try {
        const filename = req.file.fieldname + "-" + Date.now() + path.extname(req.file.originalname).toLowerCase();
        const outPath = path.join(uploadDir, filename);
        fs.writeFileSync(outPath, req.file.buffer);
        const imageUrl = `${req.protocol}://${req.get("host")}/uploads/${encodeURIComponent(filename)}`;
        return res.json({ success: true, imageUrl });
      } catch (err) {
        console.error("Local image write failed:", err?.name || "UnknownError");
        return res.status(500).json({ success: false, message: "Failed to save uploaded file" });
      }
    }

    const imageUrl = `${req.protocol}://${req.get("host")}/uploads/${encodeURIComponent(req.file.filename)}`;
    res.json({ success: true, imageUrl });
  });

  const imageDeliveryRouter = express.Router();
  imageDeliveryRouter.get("/:filename", async (req, res, next) => {
    if (!useS3) return next();

    const filename = req.params.filename;
    if (!/^[A-Za-z0-9_-]+\.(?:jpe?g|png|webp)$/i.test(filename)) {
      return res.status(404).json({ success: false, message: "Image not found" });
    }

    try {
      const object = await s3Client.send(new GetObjectCommand({
        Bucket: bucket,
        Key: `uploads/${filename}`,
      }));
      if (!object?.Body || typeof object.Body.pipe !== "function") {
        return res.status(502).json({ success: false, message: "Image storage is temporarily unavailable" });
      }

      const extension = path.extname(filename).toLowerCase();
      res.status(200);
      res.setHeader("Content-Type", MIME_TYPES_BY_EXTENSION[extension]);
      res.setHeader("Content-Disposition", "inline");
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (Number.isFinite(object.ContentLength)) {
        res.setHeader("Content-Length", String(object.ContentLength));
      }
      await pipeline(object.Body, res);
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const missingKeyCode = ["NoSuchKey", "NotFound"].includes(err?.name) ||
        ["NoSuchKey", "NotFound"].includes(err?.Code || err?.code);
      const statusCode = err?.$metadata?.httpStatusCode || err?.statusCode;
      const isMissing = missingKeyCode && (!statusCode || statusCode === 404);
      if (isMissing) return next();
      console.error("S3 image retrieval failed:", err?.name || "UnknownError");
      return res.status(502).json({
        success: false,
        message: "Image storage is temporarily unavailable",
      });
    }
  });

  router.imageDeliveryRouter = imageDeliveryRouter;
  return router;
};

const defaultRouter = createUploadRouter();
defaultRouter.createUploadRouter = createUploadRouter;
module.exports = defaultRouter;
