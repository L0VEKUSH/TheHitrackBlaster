"use strict";

const MatchOperation = require("../../models/MatchOperation");

const installInMemoryMatchOperationLedger = () => {
  const originals = {
    create: MatchOperation.create,
    findById: MatchOperation.findById,
    updateOne: MatchOperation.updateOne,
  };
  const records = new Map();

  MatchOperation.create = async (documents) => {
    const rows = Array.isArray(documents) ? documents : [documents];
    for (const row of rows) {
      if (records.has(String(row._id))) {
        const error = new Error("duplicate operation ID");
        error.code = 11000;
        throw error;
      }
    }
    for (const row of rows) records.set(String(row._id), {
      stateVersion: 0,
      stateToken: "",
      stateAction: "",
      resumeStatus: "",
      ...row,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return rows;
  };
  MatchOperation.findById = (id) => ({
    select() { return this; },
    lean: async () => {
      const record = records.get(String(id));
      return record ? { ...record } : null;
    },
  });
  MatchOperation.updateOne = async (filter, update) => {
    const record = records.get(String(filter._id));
    const matchesValue = (value, condition) => {
      if (condition && typeof condition === "object" && "$in" in condition) {
        return condition.$in.some((candidate) => candidate == null ? value == null : String(value) === String(candidate));
      }
      if (condition && typeof condition === "object" && "$exists" in condition) {
        return condition.$exists ? value !== undefined : value === undefined;
      }
      return String(value ?? "") === String(condition ?? "");
    };
    const matches = (candidateFilter) => Object.entries(candidateFilter).every(([key, condition]) => {
      if (key === "$or") return condition.some(matches);
      return matchesValue(record?.[key], condition);
    });
    if (!record || !matches(filter)) {
      return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
    }
    const before = JSON.stringify(record);
    Object.assign(record, update.$set || {});
    for (const [key, value] of Object.entries(update.$unset || {})) {
      if (value) delete record[key];
    }
    for (const [key, value] of Object.entries(update.$inc || {})) {
      record[key] = Number(record[key] || 0) + Number(value);
    }
    for (const [key, value] of Object.entries(update.$addToSet || {})) {
      const additions = value?.$each || [value];
      record[key] = record[key] || [];
      for (const addition of additions) {
        if (!record[key].some((item) => String(item) === String(addition))) record[key].push(addition);
      }
    }
    record.updatedAt = new Date();
    return {
      acknowledged: true,
      matchedCount: 1,
      modifiedCount: JSON.stringify(record) === before ? 0 : 1,
    };
  };

  return {
    records,
    restore() {
      MatchOperation.create = originals.create;
      MatchOperation.findById = originals.findById;
      MatchOperation.updateOne = originals.updateOne;
    },
  };
};

module.exports = { installInMemoryMatchOperationLedger };
