import { Router } from "express";

import {
  listVideoComments,
  listReplies,
  createComment,
  replyToComment,
  updateComment,
  deleteComment,
  likeComment,
  unlikeComment,
  setCommentPin,
  setCommentHeart,
  setCommentStatus,
  listUnansweredComments
} from "../controllers/comment.controllers.js";
import { commentValidator } from "../validators/comment.validators.js";

import authMiddleware from "../middleware/auth.middleware.js";
import authorizeRoles from "../middleware/role.middleware.js";
import requireVerifiedEmail from "../middleware/emailVerified.middleware.js";
import requireStaff from "../middleware/staff.middleware.js";
import { UserRole } from "../utils/enums.js";

const commentRouter = Router();

// All comment routes are for signed-in app users (staff are app users with users.user_type = 'staff')
commentRouter.use(authMiddleware, authorizeRoles(UserRole.USER));

// ----- Staff only -----
commentRouter.get("/staff/unanswered", requireStaff, commentValidator.unanswered, listUnansweredComments);
commentRouter.patch("/:comment_id/pin", requireStaff, commentValidator.setPin, setCommentPin);
commentRouter.patch("/:comment_id/heart", requireStaff, commentValidator.setHeart, setCommentHeart);
commentRouter.patch("/:comment_id/status", requireStaff, commentValidator.setStatus, setCommentStatus);

// ----- Comments of a video -----
commentRouter.get("/videos/:video_provider_id", commentValidator.listByVideo, listVideoComments);
commentRouter.post("/videos/:video_provider_id", requireVerifiedEmail, commentValidator.create, createComment);

// ----- Replies -----
commentRouter.get("/:comment_id/replies", commentValidator.listReplies, listReplies);
commentRouter.post("/:comment_id/replies", requireVerifiedEmail, commentValidator.reply, replyToComment);

// ----- Likes -----
commentRouter.post("/:comment_id/like", commentValidator.byId, likeComment);
commentRouter.delete("/:comment_id/like", commentValidator.byId, unlikeComment);

// ----- Edit / delete (owner; delete also staff) -----
commentRouter.patch("/:comment_id", requireVerifiedEmail, commentValidator.update, updateComment);
commentRouter.delete("/:comment_id", commentValidator.byId, deleteComment);

export default commentRouter;
