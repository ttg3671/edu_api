import { param, query, body } from "express-validator";

const moduleIdParam = param("module_id")
  .notEmpty()
  .withMessage("module_id is required")
  .bail()
  .isInt({ min: 1 })
  .withMessage("module_id must be a positive integer")
  .toInt();

export const favouriteValidator = {
  list: [
    query("limit").optional().isInt({ min: 1, max: 50 }).withMessage("limit must be between 1 and 50").toInt(),
    query("cursor").optional().isInt({ min: 1 }).withMessage("cursor must be a positive integer").toInt()
  ],

  byModule: [moduleIdParam],

  addModule: [
    body("module_id")
      .notEmpty()
      .withMessage("id is required")
      .bail()
      .isInt({ min: 1 })
      .withMessage("id must be a positive integer")
      .toInt()
  ]
};
