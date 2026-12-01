const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const { protectAdmin } = require("../middleware/auth");

const defaultUploadDir = path.join(__dirname, "..", "public", "uploads");

// Optional S3-backed uploads. Configure these env vars in production when using S3:
// UPLOAD_S3_BUCKET, AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
// Optional: UPLOAD_S3_ACL (e.g. "public-read" only when bucket ACLs are enabled).
const createUploadRouter = ({
  env = process.env,
  uploadDir = defaultUploadDir,
  s3Client: injectedS3Client,
  PutObjectCommand: injectedPutObjectCommand,
  authMiddleware = protectAdmin,
} = {}) => {
  const router = express.Router();
  fs.mkdirSync(uploadDir, { recursive: true });

  const useS3 = Boolean(
    env.UPLOAD_S3_BUCKET &&
    env.AWS_REGION &&
    env.AWS_ACCESS_KEY_ID &&
    env.AWS_SECRET_ACCESS_KEY
  );

  let s3Client = injectedS3Client;
  let PutObjectCommand = injectedPutObjectCommand;

  if (useS3 && (!s3Client || !PutObjectCommand)) {
    try {
      const { S3Client, PutObjectCommand: POC } = require("@aws-sdk/client-s3");
      s3Client = s3Client || new S3Client({ region: env.AWS_REGION });
      PutObjectCommand = PutObjectCommand || POC;
      console.log("🔁 Uploads: using S3 bucket", env.UPLOAD_S3_BUCKET);
    } catch (err) {
      console.error("⚠️ Failed to initialize S3 client:", err.message);
    }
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
      const filetypes = /jpeg|jpg|png|webp/;
      const mimetype = filetypes.test(file.mimetype);
      const extname = filetypes.test(path.extname(file.originalname).toLowerCase());
      if (mimetype && extname) {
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
      if (!s3Client || !PutObjectCommand) {
        return res.status(500).json({ success: false, message: "Media storage is unavailable" });
      }
      try {
        const bucket = env.UPLOAD_S3_BUCKET;
        const region = env.AWS_REGION;
        const key = `uploads/${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(req.file.originalname)}`;
        const configuredAcl = env.UPLOAD_S3_ACL ? String(env.UPLOAD_S3_ACL).trim() : "";

        const params = {
          Bucket: bucket,
          Key: key,
          Body: req.file.buffer,
          ContentType: req.file.mimetype,
          ...(configuredAcl ? { ACL: configuredAcl } : {}),
        };

        await s3Client.send(new PutObjectCommand(params));

        const imageUrl = `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
        return res.json({ success: true, imageUrl });
      } catch (err) {
        console.error("⚠️ S3 upload failed:", err.message);
        return res.status(502).json({ success: false, message: "Failed to upload image to storage" });
      }
    }

    // Local disk mode (intentional when S3 is not configured)
    if (req.file.buffer && !req.file.path) {
      try {
        const filename = req.file.fieldname + "-" + Date.now() + path.extname(req.file.originalname);
        const outPath = path.join(uploadDir, filename);
        fs.writeFileSync(outPath, req.file.buffer);
        return res.json({ success: true, imageUrl: `/uploads/${filename}` });
      } catch (err) {
        console.error("⚠️ Failed to write upload to disk:", err.message);
        return res.status(500).json({ success: false, message: "Failed to save uploaded file" });
      }
    }

    const imageUrl = `/uploads/${req.file.filename}`;
    res.json({ success: true, imageUrl });
  });

  return router;
};

const defaultRouter = createUploadRouter();
defaultRouter.createUploadRouter = createUploadRouter;
module.exports = defaultRouter;
