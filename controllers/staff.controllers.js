import dbConnectionPromise from "../config/db.js";
import {
  handleValidationErrors,
  createError
} from "../utils/validationHelper.js";
import {
  asyncHandler,
  sendSuccess,
  withTransaction,
  getCursorPaginationParams
} from "../utils/paginationHelper.js";
import { clearCache } from "../utils/cache.js";
import { CommentStatus } from "../utils/enums.js";
import {
  COMMENT_COLUMNS,
  COMMENT_JOINS,
  videoCachePattern,
  getAuthorSnapshot,
  getLikedSet,
  formatComment,
  fetchCommentById,
  getCommentOr404,
  notifyUser
} from "./comment.controllers.js";

// Every route using these handlers runs authMiddleware + authorizeRoles(USER) + requireStaff,
// so the viewer is always staff here.
const staffViewer = (req) => ({ id: req.user.id, isStaff: true, isReviewer: false });

/**
 * GET /staff/comments/:comment_id/thread?cursor=&limit=
 * A top-level comment with its replies (oldest first), including hidden ones,
 * so staff can read the whole conversation before replying.
 * Passing the id of a reply opens the thread it belongs to.
 */
export const getCommentThread = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { comment_id } = req.params;
  const { limit, cursor } = getCursorPaginationParams(req.query, 20);
  const db = await dbConnectionPromise;
  const viewer = staffViewer(req);

  const target = await getCommentOr404(db, comment_id);
  const rootId = target.parent_id ?? target.id;

  let repliesQuery = `
    SELECT ${COMMENT_COLUMNS} FROM comments c ${COMMENT_JOINS}
    WHERE c.parent_id = ?
  `;
  const params = [rootId];
  if (cursor) {
    repliesQuery += " AND c.id > ?";
    params.push(cursor);
  }
  repliesQuery += " ORDER BY c.id ASC LIMIT ?";
  params.push(limit + 1);

  const [rootRow, [rows]] = await Promise.all([
    fetchCommentById(db, rootId),
    db.query(repliesQuery, params)
  ]);
  if (!rootRow) throw createError("Comment not found", 404);

  const hasMore = rows.length > limit;
  const replies = hasMore ? rows.slice(0, limit) : rows;
  const likedSet = await getLikedSet(db, viewer.id, [rootRow, ...replies]);

  return res.status(200).json({
    isSuccess: true,
    data: {
      comment: formatComment(rootRow, viewer, likedSet),
      replies: replies.map(r => formatComment(r, viewer, likedSet))
    },
    nextCursor: hasMore ? replies[replies.length - 1].id : null,
    hasMore
  });
});

/**
 * POST /staff/comments/:comment_id/reply   { body, device_id? }
 * Staff reply to a top-level comment or to a reply (stays in the same thread).
 * - no subscription check and no comment rate limit for staff
 * - marks the thread as answered (staff_replied_at), so it leaves the "unanswered" list
 * - the reply shows up for everyone right away (first-page cache is cleared)
 * - the person answered gets a real-time "comment:reply" socket event
 */
export const staffReplyToComment = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { comment_id } = req.params;
  const { body, device_id } = req.body;
  const db = await dbConnectionPromise;
  const viewer = staffViewer(req);

  const target = await getCommentOr404(db, comment_id);
  if (target.status === CommentStatus.DELETED) throw createError("You can't reply to a deleted comment", 400);

  const author = await getAuthorSnapshot(db, viewer.id, device_id);
  const rootId = target.parent_id ?? target.id;
  const replyToId = target.parent_id === null ? null : target.id; // "@name" only when answering a reply

  const insertId = await withTransaction(db, async (conn) => {
    const root = await getCommentOr404(conn, rootId, true);
    if (root.status === CommentStatus.DELETED && target.id === root.id) {
      throw createError("You can't reply to a deleted comment", 400);
    }

    const [result] = await conn.query(
      `INSERT INTO comments (video_id, user_id, parent_id, reply_to_id, author_name, body)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [root.video_id, viewer.id, rootId, replyToId, author.name, body]
    );

    await conn.query(
      `UPDATE comments
       SET reply_count = reply_count + 1,
           staff_replied_at = COALESCE(staff_replied_at, NOW())
       WHERE id = ?`,
      [rootId]
    );

    return result.insertId;
  });

  await clearCache(videoCachePattern(target.video_id));

  const row = await fetchCommentById(db, insertId);
  const reply = formatComment(row, viewer);

  if (target.user_id !== viewer.id) {
    notifyUser(target.user_id, "comment:reply", {
      comment_id: rootId,
      reply_id: insertId,
      from_name: author.name,
      from_staff: true,
      body: body.length > 140 ? `${body.slice(0, 137)}...` : body
    });
  }

  return sendSuccess(res, reply, "Reply posted");
});

// ---------------------------------------------------------------------------
// Moderation (moved from comment.controllers.js)
// ---------------------------------------------------------------------------

/**
 * PATCH /comments/:comment_id/pin   { is_pinned: true|false }
 * One pinned comment per video, like YouTube.
 */
export const setCommentPin = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { comment_id } = req.params;
  const { is_pinned } = req.body;
  const db = await dbConnectionPromise;

  const videoId = await withTransaction(db, async (conn) => {
    const comment = await getCommentOr404(conn, comment_id, true);
    if (comment.parent_id !== null) throw createError("Only top-level comments can be pinned", 400);
    if (is_pinned && comment.status !== CommentStatus.VISIBLE) throw createError("Only visible comments can be pinned", 400);

    if (is_pinned) {
      await conn.query(
        "UPDATE comments SET is_pinned = 0 WHERE video_id = ? AND parent_id IS NULL AND is_pinned = 1",
        [comment.video_id]
      );
    }
    await conn.query("UPDATE comments SET is_pinned = ? WHERE id = ?", [is_pinned ? 1 : 0, comment.id]);
    return comment.video_id;
  });

  await clearCache(videoCachePattern(videoId));

  return sendSuccess(res, { comment_id: Number(comment_id), is_pinned }, is_pinned ? "Comment pinned" : "Comment unpinned");
});

/**
 * PATCH /comments/:comment_id/heart   { hearted: true|false }
 */
export const setCommentHeart = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { comment_id } = req.params;
  const { hearted } = req.body;
  const db = await dbConnectionPromise;

  const comment = await getCommentOr404(db, comment_id);
  if (comment.status !== CommentStatus.VISIBLE) throw createError("Comment not found", 404);

  await db.query("UPDATE comments SET staff_hearted = ? WHERE id = ?", [hearted ? 1 : 0, comment.id]);
  await clearCache(videoCachePattern(comment.video_id));

  if (hearted && comment.user_id !== req.user.id) {
    notifyUser(comment.user_id, "comment:heart", { comment_id: comment.id });
  }

  return sendSuccess(res, { comment_id: comment.id, staff_hearted: hearted });
});

/**
 * PATCH /comments/:comment_id/status   { status: 'visible' | 'hidden' }
 * Hide/unhide any comment or reply (moderation).
 */
export const setCommentStatus = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { comment_id } = req.params;
  const { status } = req.body;
  const db = await dbConnectionPromise;

  const videoId = await withTransaction(db, async (conn) => {
    const comment = await getCommentOr404(conn, comment_id, true);
    if (comment.status === CommentStatus.DELETED) throw createError("Comment not found", 404);
    if (comment.status === status) return comment.video_id;

    await conn.query(
      `UPDATE comments SET status = ? ${status === CommentStatus.HIDDEN ? ", is_pinned = 0" : ""} WHERE id = ?`,
      [status, comment.id]
    );

    // reply_count only counts visible replies
    if (comment.parent_id !== null) {
      await conn.query(
        status === CommentStatus.HIDDEN
          ? "UPDATE comments SET reply_count = IF(reply_count > 0, reply_count - 1, 0) WHERE id = ?"
          : "UPDATE comments SET reply_count = reply_count + 1 WHERE id = ?",
        [comment.parent_id]
      );
    }
    return comment.video_id;
  });

  await clearCache(videoCachePattern(videoId));

  return sendSuccess(res, { comment_id: Number(comment_id), status }, `Comment ${status}`);
});

/**
 * GET /comments/staff/unanswered?video_provider_id=&cursor=&limit=
 * Top-level comments that no staff member has replied to yet, newest first.
 */
export const listUnansweredComments = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { video_provider_id } = req.query;
  const { limit, cursor } = getCursorPaginationParams(req.query, 20);
  const db = await dbConnectionPromise;

  const viewer = { id: req.user.id, isStaff: true };

  let query = `
    SELECT ${COMMENT_COLUMNS},
      v.video_provider_id, v.thumbnail_url AS video_thumbnail,
      l.title AS lesson_title, m.id AS module_id, m.title AS module_title
    FROM comments c
    ${COMMENT_JOINS}
    JOIN videos v ON v.id = c.video_id
    JOIN lessons l ON l.id = v.lesson_id
    JOIN syllabus s ON s.id = l.syllabus_id
    JOIN modules m ON m.id = s.module_id
    WHERE c.parent_id IS NULL AND c.staff_replied_at IS NULL AND c.status = ?
  `;
  const params = [CommentStatus.VISIBLE];

  if (video_provider_id) {
    query += " AND v.video_provider_id = ?";
    params.push(video_provider_id);
  }
  if (cursor) {
    query += " AND c.id < ?";
    params.push(cursor);
  }
  query += " ORDER BY c.id DESC LIMIT ?";
  params.push(limit + 1);

  const [rows] = await db.query(query, params);
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const likedSet = await getLikedSet(db, viewer.id, items);

  return res.status(200).json({
    isSuccess: true,
    data: items.map(r => ({
      ...formatComment(r, viewer, likedSet),
      video: {
        video_provider_id: r.video_provider_id,
        thumbnail: r.video_thumbnail,
        lesson_title: r.lesson_title,
        module_id: r.module_id,
        module_title: r.module_title
      }
    })),
    nextCursor: hasMore ? items[items.length - 1].id : null,
    hasMore
  });
});
