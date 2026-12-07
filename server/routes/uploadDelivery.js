const express = require("express");

// Keep production and integration tests on the same upload delivery order.
const mountUploadDelivery = (app, uploadRouter, uploadDir) => {
  // Override Helmet's default `same-origin` CORP only for public image delivery
  // so split-origin frontends can load uploaded assets without weakening API routes.
  app.use("/uploads", (_req, res, next) => {
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    next();
  });
  app.use("/uploads", uploadRouter.imageDeliveryRouter);
  app.use("/uploads", express.static(uploadDir));
  app.use("/uploads", (_req, res) => {
    res.status(404).json({ success: false, message: "Image not found" });
  });
};

module.exports = { mountUploadDelivery };
