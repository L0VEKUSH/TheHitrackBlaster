const express = require("express");

// Keep production and integration tests on the same upload delivery order.
const mountUploadDelivery = (app, uploadRouter, uploadDir) => {
  app.use("/uploads", uploadRouter.imageDeliveryRouter);
  app.use("/uploads", express.static(uploadDir));
  app.use("/uploads", (_req, res) => {
    res.status(404).json({ success: false, message: "Image not found" });
  });
};

module.exports = { mountUploadDelivery };
