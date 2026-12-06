import { body, param, query } from "express-validator";

export const COMMENT_MAX_LENGTH = 2000;

const commentIdParam = param("comment_id")
  .notEmpty()
  .withMessage("comment_id is required")
  .bail()
  .isInt({ min: 1 })
  .withMessage("comment_id must be a positive integer")
  .toInt();

const videoProviderIdParam = param("video_provider_id")
  .trim()
  .notEmpty()
  .withMessage("video_provider_id is required")
  .bail()
  .isString()
  .isLength({ max: 50 })
  .withMessage("Invalid video_provider_id");

const cursorQuery = [
  query("limit").optional().isInt({ min: 1, max: 50 }).withMessage("limit must be between 1 and 50").toInt(),
  query("cursor").optional().isInt({ min: 1 }).withMessage("cursor must be a positive integer").toInt()
];

const bodyText = body("body")
  .isString()
  .withMessage("body must be a string")
  .bail()
  .trim()
  .notEmpty()
  .withMessage("Comment cannot be empty")
  .bail()
  .isLength({ max: COMMENT_MAX_LENGTH })
  .withMessage(`Comment cannot exceed ${COMMENT_MAX_LENGTH} characters`);

// Optional device id: used to pick the per-device profile name/avatar for the author
const deviceIdBody = body("device_id")
  .optional({ values: "falsy" })
  .isString()
  .isLength({ max: 255 })
  .withMessage("Invalid device_id");

export const commentValidator = {
  listByVideo: [videoProviderIdParam, ...cursorQuery],

  create: [videoProviderIdParam, bodyText, deviceIdBody],

  listReplies: [commentIdParam, ...cursorQuery],

  reply: [commentIdParam, bodyText, deviceIdBody],

  update: [commentIdParam, bodyText],

  byId: [commentIdParam],

  // Staff
  setPin: [
    commentIdParam,
    body("is_pinned").isBoolean().withMessage("is_pinned must be true or false").toBoolean()
  ],

  setHeart: [
    commentIdParam,
    body("hearted").isBoolean().withMessage("hearted must be true or false").toBoolean()
  ],

  setStatus: [
    commentIdParam,
    body("status").isIn(["visible", "hidden"]).withMessage("status must be 'visible' or 'hidden'")
  ],

  unanswered: [
    ...cursorQuery,
    query("video_provider_id").optional().trim().isString().isLength({ max: 50 }).withMessage("Invalid video_provider_id")
  ]
};
