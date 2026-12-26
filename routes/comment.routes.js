import { Router } from "express";

import {
  listVideoComments,
  listReplies,
  createComment,
  replyToComment,
  updateComment,
  deleteComment,
  likeComment,
  dislikeComment,
  unlikeComment
} from "../controllers/comment.controllers.js";
import { commentValidator } from "../validators/comment.validators.js";

import authMiddleware from "../middleware/auth.middleware.js";
import authorizeRoles from "../middleware/role.middleware.js";
import requireVerifiedEmail from "../middleware/emailVerified.middleware.js";
import { UserRole } from "../utils/enums.js";

const commentRouter = Router();

// All comment routes are for signed-in app users.
// Staff-only actions (reply as staff, pin, heart, hide/show, unanswered list) live in routes/staff.routes.js.
commentRouter.use(authMiddleware, authorizeRoles(UserRole.USER));

// ----- Comments of a video -----
commentRouter.get("/videos/:video_provider_id", commentValidator.listByVideo, listVideoComments);
commentRouter.post("/videos/:video_provider_id", requireVerifiedEmail, commentValidator.create, createComment);

// ----- Replies -----
commentRouter.get("/:comment_id/replies", commentValidator.listReplies, listReplies);
commentRouter.post("/:comment_id/replies", requireVerifiedEmail, commentValidator.reply, replyToComment);

// ----- Likes / dislikes (comments and replies; POST toggles) -----
commentRouter.post("/:comment_id/like", commentValidator.byId, likeComment);
commentRouter.post("/:comment_id/dislike", commentValidator.byId, dislikeComment);
commentRouter.delete("/:comment_id/like", commentValidator.byId, unlikeComment);

// ----- Edit / delete (owner; delete also staff) -----
commentRouter.patch("/:comment_id", requireVerifiedEmail, commentValidator.update, updateComment);
commentRouter.delete("/:comment_id", commentValidator.byId, deleteComment);

export default commentRouter;
