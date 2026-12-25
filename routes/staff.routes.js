import { Router } from "express";

import {
  getCommentThread,
  staffReplyToComment,
  setCommentPin,
  setCommentHeart,
  setCommentStatus,
  listUnansweredComments
} from "../controllers/staff.controllers.js";
import { commentValidator } from "../validators/comment.validators.js";

import authMiddleware from "../middleware/auth.middleware.js";
import authorizeRoles from "../middleware/role.middleware.js";
import requireStaff from "../middleware/staff.middleware.js";
import { UserRole } from "../utils/enums.js";

const staffRouter = Router();

// Logged-in app user (valid access token) whose users.user_type = 'staff'.
// requireStaff checks the DB on every request, so removing staff rights takes effect immediately.
staffRouter.use(authMiddleware, authorizeRoles(UserRole.USER), requireStaff);

// ----- Inbox -----
// Comments no staff member has replied to yet (newest first)
staffRouter.get("/comments/unanswered", commentValidator.unanswered, listUnansweredComments);

// A comment with all its replies, to read before answering
staffRouter.get("/comments/:comment_id/thread", commentValidator.listReplies, getCommentThread);

// ----- Reply -----
staffRouter.post("/comments/:comment_id/reply", commentValidator.reply, staffReplyToComment);

// ----- Moderation -----
staffRouter.patch("/comments/:comment_id/pin", commentValidator.setPin, setCommentPin);
staffRouter.patch("/comments/:comment_id/heart", commentValidator.setHeart, setCommentHeart);
staffRouter.patch("/comments/:comment_id/status", commentValidator.setStatus, setCommentStatus);

export default staffRouter;
