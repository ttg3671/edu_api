import dbConnectionPromise from "../config/db.js";
import logger from "../libs/logger.js";
import {
  handleValidationErrors,
  createError
} from "../utils/validationHelper.js";
import {
  asyncHandler,
  sendSuccess,
  withTransaction
} from '../utils/paginationHelper.js';
import { clearCache } from "../utils/cache.js";

// remove user account
export const userAccount = asyncHandler(async (req, res) => {
  const user_id = req.user?.id;

  if (!user_id) {
    throw createError("Unauthorized / User ID missing", 401);
  }

  const db = await dbConnectionPromise;

  const affectedVideoIds = await withTransaction(db, async (connection) => {
    const [[user]] = await connection.query(
      "SELECT id FROM users WHERE id = ? LIMIT 1 FOR UPDATE",
      [user_id]
    );

    if (!user) {
      throw createError("User not found. Please log in again...", 404);
    }

    // ---- Comments: keep other people's counters correct before removing rows ----

    // Videos whose comment lists change (for cache invalidation after commit)
    const [videoRows] = await connection.query(
      "SELECT DISTINCT video_id FROM comments WHERE user_id = ?",
      [user_id]
    );

    // 1. Likes and dislikes this user gave on other people's comments
    await connection.query(
      `UPDATE comments c
       JOIN comment_likes cl ON cl.comment_id = c.id
       SET c.like_count = IF(cl.reaction = 'like' AND c.like_count > 0, c.like_count - 1, c.like_count),
           c.dislike_count = IF(cl.reaction = 'dislike' AND c.dislike_count > 0, c.dislike_count - 1, c.dislike_count)
       WHERE cl.user_id = ?`,
      [user_id]
    );
    await connection.query("DELETE FROM comment_likes WHERE user_id = ?", [user_id]);

    // 2. Visible replies this user wrote in other people's threads
    const [replyCounts] = await connection.query(
      `SELECT parent_id, COUNT(*) AS cnt
       FROM comments
       WHERE user_id = ? AND parent_id IS NOT NULL AND status = 'visible'
       GROUP BY parent_id`,
      [user_id]
    );
    for (const { parent_id, cnt } of replyCounts) {
      await connection.query(
        "UPDATE comments SET reply_count = IF(reply_count > ?, reply_count - ?, 0) WHERE id = ?",
        [cnt, cnt, parent_id]
      );
    }

    // 3. Remove the user's replies, then their top-level comments
    //    (replies by others under those comments go with them, like YouTube)
    await connection.query(
      "DELETE FROM comments WHERE user_id = ? AND parent_id IS NOT NULL",
      [user_id]
    );
    await connection.query(
      "DELETE FROM comments WHERE user_id = ? AND parent_id IS NULL",
      [user_id]
    );

    // 4. Other people's "deleted" threads that are now empty
    const parentIds = replyCounts.map(r => r.parent_id);
    if (parentIds.length) {
      await connection.query(
        `DELETE c FROM comments c
         LEFT JOIN comments r ON r.parent_id = c.id
         WHERE c.id IN (?) AND c.status = 'deleted' AND r.id IS NULL`,
        [parentIds]
      );
    }

    // ---- Everything else owned by the user (explicit, not relying on FK cascades) ----
    await connection.query("DELETE FROM user_favourites WHERE user_id = ?", [user_id]);
    await connection.query("DELETE FROM continue_watching WHERE user_id = ?", [user_id]);
    await connection.query("DELETE FROM user_profiles WHERE user_id = ?", [user_id]);
    await connection.query("DELETE FROM user_devices WHERE user_id = ?", [user_id]);
    await connection.query("DELETE FROM user_subscriptions WHERE user_id = ?", [user_id]);

    const [result] = await connection.query("DELETE FROM users WHERE id = ?", [user_id]);

    if (result.affectedRows === 0) {
      throw createError("Failed to delete account. Try again...", 500);
    }

    return videoRows.map(r => r.video_id);
  });

  // Cache cleanup after commit (failures are logged inside clearCache)
  try {
    await Promise.all([
      ...affectedVideoIds.map(id => clearCache(`comments:video:${id}:*`)),
      clearCache(`continue_watching:${user_id}*`),
      clearCache(`user_profile:${user_id}*`),
      clearCache(`user_profiles:${user_id}*`)
    ]);
  } catch (err) {
    logger.error("Cache cleanup after account deletion failed:", err);
  }

  return sendSuccess(res, null, "User account deleted successfully");
});
