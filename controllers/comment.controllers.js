import dbConnectionPromise from "../config/db.js";
import redisClient from "../config/redis.js";
import socketIO from "../config/socket.js";
import logger from "../libs/logger.js";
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
import { getOrSetCache, clearCache } from "../utils/cache.js";
import { isReviewer, generateDeviceFingerprint } from "../utils/authHelper.js";
import { CommentStatus, UserType } from "../utils/enums.js";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
const FIRST_PAGE_CACHE_TTL = 30;      // seconds: first page of a video's comments
const COMMENT_RATE_LIMIT = 10;        // max comments + replies ...
const COMMENT_RATE_WINDOW = 60;       // ... per user per this many seconds
const DEFAULT_AUTHOR_NAME = "Usuario";

// Columns returned for every comment (c = comments, u = author, rt = replied-to comment)
const COMMENT_COLUMNS = `
  c.id, c.video_id, c.user_id, c.parent_id, c.reply_to_id,
  c.author_name, c.author_avatar, c.body, c.status,
  c.is_pinned, c.staff_hearted, c.like_count, c.reply_count,
  c.edited_at, c.created_at,
  (u.user_type = '${UserType.STAFF}') AS author_is_staff,
  rt.author_name AS reply_to_name
`;
const COMMENT_JOINS = `
  JOIN users u ON u.id = c.user_id
  LEFT JOIN comments rt ON rt.id = c.reply_to_id
`;

const videoCachePattern = (videoId) => `comments:video:${videoId}:*`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** user_type + reviewer flag of the current user, read from the DB */
const getViewer = async (db, userId) => {
  const [[user]] = await db.query(
    "SELECT email, user_type FROM users WHERE id = ? LIMIT 1",
    [userId]
  );
  if (!user) throw createError("User not found. Please log in again...", 401);
  return {
    id: userId,
    isStaff: user.user_type === UserType.STAFF,
    isReviewer: isReviewer(user.email)
  };
};

/** Find an active video by its provider id (the id the app already uses) */
const resolveVideo = async (db, videoProviderId) => {
  const [[video]] = await db.query(`
    SELECT v.id, m.is_free
    FROM videos v
    JOIN lessons l ON v.lesson_id = l.id
    JOIN syllabus s ON l.syllabus_id = s.id
    JOIN modules m ON s.module_id = m.id
    WHERE v.video_provider_id = ? AND m.is_active = 1
    LIMIT 1
  `, [videoProviderId]);
  if (!video) throw createError("Video not found", 404);
  return video;
};

/** Same access rule as watching the video: free, staff, reviewer or active subscription */
const assertVideoAccess = async (db, viewer, videoId, isFree) => {
  if (isFree === undefined) {
    const [[row]] = await db.query(`
      SELECT m.is_free
      FROM videos v
      JOIN lessons l ON v.lesson_id = l.id
      JOIN syllabus s ON l.syllabus_id = s.id
      JOIN modules m ON s.module_id = m.id
      WHERE v.id = ? AND m.is_active = 1
      LIMIT 1
    `, [videoId]);
    if (!row) throw createError("Video not found", 404);
    isFree = row.is_free;
  }

  if (isFree === 1 || viewer.isStaff || viewer.isReviewer) return;

  const [[subscription]] = await db.query(
    `SELECT 1 FROM user_subscriptions
     WHERE user_id = ? AND status IN ('active', 'trialing') AND current_period_end > NOW()
     LIMIT 1`,
    [viewer.id]
  );
  if (!subscription) throw createError("Active subscription required", 403);
};

/** Name/avatar shown on the comment: the profile of this device, else any profile, else default */
const getAuthorSnapshot = async (db, userId, rawDeviceId) => {
  if (rawDeviceId) {
    const fp = /^[a-f0-9]{64}$/i.test(rawDeviceId) ? rawDeviceId : generateDeviceFingerprint(rawDeviceId);
    const [[profile]] = await db.query(
      `SELECT name, avatar_url FROM user_profiles
       WHERE user_id = ? AND device_fingerprint = ? AND name IS NOT NULL AND name <> ''
       LIMIT 1`,
      [userId, fp]
    );
    if (profile) return { name: profile.name, avatar: profile.avatar_url || null };
  }

  const [[anyProfile]] = await db.query(
    `SELECT name, avatar_url FROM user_profiles
     WHERE user_id = ? AND name IS NOT NULL AND name <> ''
     ORDER BY updated_at DESC
     LIMIT 1`,
    [userId]
  );
  if (anyProfile) return { name: anyProfile.name, avatar: anyProfile.avatar_url || null };

  return { name: DEFAULT_AUTHOR_NAME, avatar: null };
};

/** Simple fixed-window limiter in Redis; fails open if Redis is down */
const assertCommentRateLimit = async (userId) => {
  const key = `ratelimit:comments:${userId}`;
  let count;
  try {
    count = await redisClient.incr(key);
    if (count === 1) await redisClient.expire(key, COMMENT_RATE_WINDOW);
  } catch (err) {
    logger.error("Comment rate limiter error:", err);
    return;
  }
  if (count > COMMENT_RATE_LIMIT) {
    throw createError("Estás comentando demasiado rápido. Inténtalo de nuevo en un momento.", 429);
  }
};

/** Which of these comments has the viewer liked? */
const getLikedSet = async (db, userId, comments) => {
  const ids = comments.filter(c => c.status !== CommentStatus.DELETED).map(c => c.id);
  if (!ids.length) return new Set();
  const [rows] = await db.query(
    "SELECT comment_id FROM comment_likes WHERE user_id = ? AND comment_id IN (?)",
    [userId, ids]
  );
  return new Set(rows.map(r => r.comment_id));
};

/** Shape a DB row for the API (never exposes user ids) */
const formatComment = (row, viewer, likedSet = new Set()) => {
  const isDeleted = row.status === CommentStatus.DELETED;
  const isRoot = row.parent_id === null;

  const comment = {
    id: row.id,
    parent_id: row.parent_id,
    reply_to_id: row.reply_to_id,
    reply_to_name: row.reply_to_id ? row.reply_to_name || null : null,
    author: isDeleted ? null : {
      name: row.author_name,
      avatar: row.author_avatar,
      is_staff: Boolean(Number(row.author_is_staff))
    },
    body: isDeleted ? null : row.body,
    is_deleted: isDeleted,
    is_pinned: Boolean(row.is_pinned),
    staff_hearted: Boolean(row.staff_hearted),
    like_count: Number(row.like_count) || 0,
    is_edited: Boolean(row.edited_at),
    created_at: row.created_at,
    liked_by_me: likedSet.has(row.id),
    is_mine: !isDeleted && row.user_id === viewer.id
  };

  if (isRoot) comment.reply_count = Number(row.reply_count) || 0;
  if (viewer.isStaff) comment.status = row.status;

  return comment;
};

const fetchCommentById = async (db, commentId) => {
  const [[row]] = await db.query(
    `SELECT ${COMMENT_COLUMNS} FROM comments c ${COMMENT_JOINS} WHERE c.id = ? LIMIT 1`,
    [commentId]
  );
  return row;
};

/** Load a comment (with FOR UPDATE inside transactions) or 404 */
const getCommentOr404 = async (conn, commentId, forUpdate = false) => {
  const [[row]] = await conn.query(
    `SELECT id, video_id, user_id, parent_id, status, is_pinned
     FROM comments WHERE id = ? LIMIT 1 ${forUpdate ? "FOR UPDATE" : ""}`,
    [commentId]
  );
  if (!row) throw createError("Comment not found", 404);
  return row;
};

/** Statuses a viewer may see in lists */
const visibleStatuses = (viewer) => viewer.isStaff
  ? [CommentStatus.VISIBLE, CommentStatus.HIDDEN, CommentStatus.DELETED]
  : [CommentStatus.VISIBLE, CommentStatus.DELETED];

const notifyUser = (userId, event, data) => {
  try {
    socketIO.notify(`user_${userId}`, event, data);
  } catch (err) {
    logger.error(`Failed to send ${event} socket notification:`, err);
  }
};

// ---------------------------------------------------------------------------
// Public (any signed-in user with access to the video)
// ---------------------------------------------------------------------------

/**
 * GET /comments/videos/:video_provider_id
 * Top-level comments, newest first. First page also returns pinned comments.
 */
export const listVideoComments = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { video_provider_id } = req.params;
  const { limit, cursor } = getCursorPaginationParams(req.query, 20);
  const db = await dbConnectionPromise;

  const viewer = await getViewer(db, req.user.id);
  const video = await resolveVideo(db, video_provider_id);
  await assertVideoAccess(db, viewer, video.id, video.is_free);

  const statuses = visibleStatuses(viewer);

  const loadPage = async () => {
    const pinned = cursor ? [] : (await db.query(
      `SELECT ${COMMENT_COLUMNS} FROM comments c ${COMMENT_JOINS}
       WHERE c.video_id = ? AND c.parent_id IS NULL AND c.is_pinned = 1 AND c.status IN (?)
       ORDER BY c.id DESC`,
      [video.id, statuses]
    ))[0];

    let query = `
      SELECT ${COMMENT_COLUMNS} FROM comments c ${COMMENT_JOINS}
      WHERE c.video_id = ? AND c.parent_id IS NULL AND c.is_pinned = 0 AND c.status IN (?)
    `;
    const params = [video.id, statuses];
    if (cursor) {
      query += " AND c.id < ?";
      params.push(cursor);
    }
    query += " ORDER BY c.id DESC LIMIT ?";
    params.push(limit + 1);

    const [rows] = await db.query(query, params);
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;

    return {
      pinned,
      items,
      nextCursor: hasMore ? items[items.length - 1].id : null,
      hasMore
    };
  };

  // Cache only the shared first page for normal users (staff also see hidden comments)
  const page = (!cursor && !viewer.isStaff)
    ? await getOrSetCache(`comments:video:${video.id}:first:${limit}`, loadPage, FIRST_PAGE_CACHE_TTL)
    : await loadPage();

  const all = [...page.pinned, ...page.items];
  const likedSet = await getLikedSet(db, viewer.id, all);

  return res.status(200).json({
    isSuccess: true,
    data: {
      pinned: page.pinned.map(r => formatComment(r, viewer, likedSet)),
      comments: page.items.map(r => formatComment(r, viewer, likedSet))
    },
    nextCursor: page.nextCursor,
    hasMore: page.hasMore
  });
});

/**
 * GET /comments/:comment_id/replies
 * Replies of a top-level comment, oldest first (like YouTube).
 */
export const listReplies = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { comment_id } = req.params;
  const { limit, cursor } = getCursorPaginationParams(req.query, 20);
  const db = await dbConnectionPromise;

  const viewer = await getViewer(db, req.user.id);
  const root = await getCommentOr404(db, comment_id);
  if (root.parent_id !== null) throw createError("Replies can only be listed for a top-level comment", 400);
  if (root.status === CommentStatus.HIDDEN && !viewer.isStaff) throw createError("Comment not found", 404);

  await assertVideoAccess(db, viewer, root.video_id);

  let query = `
    SELECT ${COMMENT_COLUMNS} FROM comments c ${COMMENT_JOINS}
    WHERE c.parent_id = ? AND c.status IN (?)
  `;
  const params = [root.id, visibleStatuses(viewer)];
  if (cursor) {
    query += " AND c.id > ?";
    params.push(cursor);
  }
  query += " ORDER BY c.id ASC LIMIT ?";
  params.push(limit + 1);

  const [rows] = await db.query(query, params);
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const likedSet = await getLikedSet(db, viewer.id, items);

  return res.status(200).json({
    isSuccess: true,
    data: items.map(r => formatComment(r, viewer, likedSet)),
    nextCursor: hasMore ? items[items.length - 1].id : null,
    hasMore
  });
});

/**
 * POST /comments/videos/:video_provider_id   { body, device_id? }
 * Create a top-level comment.
 */
export const createComment = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { video_provider_id } = req.params;
  const { body, device_id } = req.body;
  const db = await dbConnectionPromise;

  const viewer = await getViewer(db, req.user.id);
  const video = await resolveVideo(db, video_provider_id);
  await assertVideoAccess(db, viewer, video.id, video.is_free);
  await assertCommentRateLimit(viewer.id);

  const author = await getAuthorSnapshot(db, viewer.id, device_id);

  // A staff member's own comment never shows up as "unanswered"
  const [result] = await db.query(
    `INSERT INTO comments (video_id, user_id, author_name, author_avatar, body, staff_replied_at)
     VALUES (?, ?, ?, ?, ?, ${viewer.isStaff ? "NOW()" : "NULL"})`,
    [video.id, viewer.id, author.name, author.avatar, body]
  );

  await clearCache(videoCachePattern(video.id));

  const row = await fetchCommentById(db, result.insertId);
  return sendSuccess(res, formatComment(row, viewer), "Comment posted");
});

/**
 * POST /comments/:comment_id/replies   { body, device_id? }
 * Reply to a top-level comment or to another reply (stays in the same thread).
 */
export const replyToComment = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { comment_id } = req.params;
  const { body, device_id } = req.body;
  const db = await dbConnectionPromise;

  const viewer = await getViewer(db, req.user.id);
  const target = await getCommentOr404(db, comment_id);
  if (target.status !== CommentStatus.VISIBLE) throw createError("You can't reply to this comment", 400);

  await assertVideoAccess(db, viewer, target.video_id);
  await assertCommentRateLimit(viewer.id);

  const author = await getAuthorSnapshot(db, viewer.id, device_id);
  const rootId = target.parent_id ?? target.id;
  const replyToId = target.parent_id === null ? null : target.id; // "@name" only when answering a reply

  const insertId = await withTransaction(db, async (conn) => {
    const root = await getCommentOr404(conn, rootId, true);
    if (root.status !== CommentStatus.VISIBLE) throw createError("You can't reply to this comment", 400);

    const [result] = await conn.query(
      `INSERT INTO comments (video_id, user_id, parent_id, reply_to_id, author_name, author_avatar, body)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [root.video_id, viewer.id, rootId, replyToId, author.name, author.avatar, body]
    );

    await conn.query(
      `UPDATE comments
       SET reply_count = reply_count + 1
           ${viewer.isStaff ? ", staff_replied_at = COALESCE(staff_replied_at, NOW())" : ""}
       WHERE id = ?`,
      [rootId]
    );

    return result.insertId;
  });

  await clearCache(videoCachePattern(target.video_id));

  const row = await fetchCommentById(db, insertId);
  const reply = formatComment(row, viewer);

  // Real-time notification to the person who was answered
  if (target.user_id !== viewer.id) {
    notifyUser(target.user_id, "comment:reply", {
      comment_id: rootId,
      reply_id: insertId,
      from_name: author.name,
      from_staff: viewer.isStaff,
      body: body.length > 140 ? `${body.slice(0, 137)}...` : body
    });
  }

  return sendSuccess(res, reply, "Reply posted");
});

/**
 * PATCH /comments/:comment_id   { body }
 * Edit your own comment or reply.
 */
export const updateComment = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { comment_id } = req.params;
  const { body } = req.body;
  const db = await dbConnectionPromise;

  const viewer = await getViewer(db, req.user.id);
  const comment = await getCommentOr404(db, comment_id);
  if (comment.user_id !== viewer.id) throw createError("You can only edit your own comments", 403);
  if (comment.status !== CommentStatus.VISIBLE) throw createError("This comment can't be edited", 400);

  await db.query(
    "UPDATE comments SET body = ?, edited_at = NOW() WHERE id = ?",
    [body, comment.id]
  );

  await clearCache(videoCachePattern(comment.video_id));

  const row = await fetchCommentById(db, comment.id);
  return sendSuccess(res, formatComment(row, viewer), "Comment updated");
});

/**
 * DELETE /comments/:comment_id
 * Owner or staff. A top-level comment that still has replies becomes
 * "Comentario eliminado" so the thread stays; everything else is removed.
 */
export const deleteComment = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { comment_id } = req.params;
  const db = await dbConnectionPromise;

  const viewer = await getViewer(db, req.user.id);

  const videoId = await withTransaction(db, async (conn) => {
    const comment = await getCommentOr404(conn, comment_id, true);
    if (comment.status === CommentStatus.DELETED) throw createError("Comment not found", 404);
    if (comment.user_id !== viewer.id && !viewer.isStaff) {
      throw createError("You can only delete your own comments", 403);
    }

    if (comment.parent_id === null) {
      const [[hasReplies]] = await conn.query(
        "SELECT 1 AS found FROM comments WHERE parent_id = ? LIMIT 1",
        [comment.id]
      );

      if (hasReplies) {
        await conn.query(
          `UPDATE comments
           SET status = ?, body = '', is_pinned = 0, staff_hearted = 0
           WHERE id = ?`,
          [CommentStatus.DELETED, comment.id]
        );
        await conn.query("DELETE FROM comment_likes WHERE comment_id = ?", [comment.id]);
        await conn.query("UPDATE comments SET like_count = 0 WHERE id = ?", [comment.id]);
      } else {
        await conn.query("DELETE FROM comments WHERE id = ?", [comment.id]);
      }
      return comment.video_id;
    }

    // It's a reply
    const root = await getCommentOr404(conn, comment.parent_id, true);
    await conn.query("DELETE FROM comments WHERE id = ?", [comment.id]);

    if (comment.status === CommentStatus.VISIBLE) {
      await conn.query(
        "UPDATE comments SET reply_count = IF(reply_count > 0, reply_count - 1, 0) WHERE id = ?",
        [root.id]
      );
    }

    // Last reply of an already-deleted top-level comment: remove the empty thread too
    if (root.status === CommentStatus.DELETED) {
      const [[remaining]] = await conn.query(
        "SELECT 1 AS found FROM comments WHERE parent_id = ? LIMIT 1",
        [root.id]
      );
      if (!remaining) await conn.query("DELETE FROM comments WHERE id = ?", [root.id]);
    }

    return comment.video_id;
  });

  await clearCache(videoCachePattern(videoId));

  return sendSuccess(res, null, "Comment deleted");
});

/**
 * POST /comments/:comment_id/like
 */
export const likeComment = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { comment_id } = req.params;
  const db = await dbConnectionPromise;

  const viewer = await getViewer(db, req.user.id);
  const comment = await getCommentOr404(db, comment_id);
  if (comment.status !== CommentStatus.VISIBLE) throw createError("Comment not found", 404);

  const likeCount = await withTransaction(db, async (conn) => {
    const [result] = await conn.query(
      "INSERT IGNORE INTO comment_likes (comment_id, user_id) VALUES (?, ?)",
      [comment.id, viewer.id]
    );
    if (result.affectedRows) {
      await conn.query("UPDATE comments SET like_count = like_count + 1 WHERE id = ?", [comment.id]);
    }
    const [[row]] = await conn.query("SELECT like_count FROM comments WHERE id = ?", [comment.id]);
    return Number(row?.like_count) || 0;
  });

  return sendSuccess(res, { comment_id: comment.id, liked_by_me: true, like_count: likeCount });
});

/**
 * DELETE /comments/:comment_id/like
 */
export const unlikeComment = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { comment_id } = req.params;
  const db = await dbConnectionPromise;

  const viewer = await getViewer(db, req.user.id);
  const comment = await getCommentOr404(db, comment_id);

  const likeCount = await withTransaction(db, async (conn) => {
    const [result] = await conn.query(
      "DELETE FROM comment_likes WHERE comment_id = ? AND user_id = ?",
      [comment.id, viewer.id]
    );
    if (result.affectedRows) {
      await conn.query(
        "UPDATE comments SET like_count = IF(like_count > 0, like_count - 1, 0) WHERE id = ?",
        [comment.id]
      );
    }
    const [[row]] = await conn.query("SELECT like_count FROM comments WHERE id = ?", [comment.id]);
    return Number(row?.like_count) || 0;
  });

  return sendSuccess(res, { comment_id: comment.id, liked_by_me: false, like_count: likeCount });
});

// ---------------------------------------------------------------------------
// Staff only (routes use requireStaff)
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
