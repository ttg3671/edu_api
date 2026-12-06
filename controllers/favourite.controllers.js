import dbConnectionPromise from "../config/db.js";
import {
  handleValidationErrors,
  createError
} from "../utils/validationHelper.js";
import {
  asyncHandler,
  sendSuccess,
  getCursorPaginationParams,
  sendCursorPaginatedResponse
} from "../utils/paginationHelper.js";

/**
 * GET /favourites — the current user's saved modules, newest first.
 * Cursor = module_id of the last item of the previous page.
 */
export const listFavourites = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const user_id = req.user?.id;
  if (!user_id) throw createError("Unauthorized", 401);

  const { limit, cursor } = getCursorPaginationParams(req.query, 20);
  const db = await dbConnectionPromise;

  let query = `
    SELECT
      m.id,
      m.title,
      m.description,
      m.thumbnail_url,
      m.is_free,
      f.created_at AS favourited_at
    FROM user_favourites f
    JOIN modules m ON m.id = f.module_id
    WHERE f.user_id = ? AND m.is_active = 1
  `;
  const params = [user_id];

  if (cursor) {
    query += `
      AND (f.created_at, f.module_id) < (
        SELECT created_at, module_id FROM user_favourites WHERE user_id = ? AND module_id = ?
      )
    `;
    params.push(user_id, cursor);
  }

  query += ` ORDER BY f.created_at DESC, f.module_id DESC LIMIT ?`;
  params.push(limit + 1);

  const [rows] = await db.query(query, params);

  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? data[data.length - 1].id : null;

  return sendCursorPaginatedResponse(res, data, { nextCursor, hasMore });
});

/**
 * GET /favourites/:module_id — is this module in the user's favourites?
 */
export const getFavouriteStatus = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const user_id = req.user?.id;
  if (!user_id) throw createError("Unauthorized", 401);

  const { module_id } = req.params;
  const db = await dbConnectionPromise;

  const [[row]] = await db.query(
    "SELECT 1 AS found FROM user_favourites WHERE user_id = ? AND module_id = ? LIMIT 1",
    [user_id, module_id]
  );

  return sendSuccess(res, { module_id, is_favourite: Boolean(row) });
});

/**
 * POST /favourites/:module_id — save a module (idempotent).
 */
export const addFavourite = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const user_id = req.user?.id;
  if (!user_id) throw createError("Unauthorized", 401);

  const { module_id } = req.params;
  const db = await dbConnectionPromise;

  const [[module]] = await db.query(
    "SELECT id FROM modules WHERE id = ? AND is_active = 1 LIMIT 1",
    [module_id]
  );
  if (!module) throw createError("Module not found", 404);

  await db.query(
    "INSERT IGNORE INTO user_favourites (user_id, module_id) VALUES (?, ?)",
    [user_id, module_id]
  );

  return sendSuccess(res, { module_id, is_favourite: true }, "Module added to favourites");
});

/**
 * DELETE /favourites/:module_id — remove a module (idempotent).
 */
export const removeFavourite = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const user_id = req.user?.id;
  if (!user_id) throw createError("Unauthorized", 401);

  const { module_id } = req.params;
  const db = await dbConnectionPromise;

  await db.query(
    "DELETE FROM user_favourites WHERE user_id = ? AND module_id = ?",
    [user_id, module_id]
  );

  return sendSuccess(res, { module_id, is_favourite: false }, "Module removed from favourites");
});
