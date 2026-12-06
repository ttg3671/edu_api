import dbConnectionPromise from "../config/db.js";
import { UserType } from "../utils/enums.js";

/**
 * Read users.user_type from the DB (not from the JWT) so that
 * granting/removing staff rights takes effect immediately.
 * @param {Object} db - pool or connection
 * @param {number} userId
 * @returns {Promise<boolean>}
 */
export const isStaffUser = async (db, userId) => {
  if (!userId) return false;
  const [[row]] = await db.query(
    "SELECT user_type FROM users WHERE id = ? LIMIT 1",
    [userId]
  );
  return row?.user_type === UserType.STAFF;
};

/**
 * Allow the request only for app users whose users.user_type = 'staff'.
 * Must run after authMiddleware + authorizeRoles(UserRole.USER).
 */
const requireStaff = async (req, res, next) => {
  try {
    const db = await dbConnectionPromise;
    if (!(await isStaffUser(db, req.user?.id))) {
      const error = new Error("Forbidden: staff only.");
      error.statusCode = 403;
      return next(error);
    }
    req.user.isStaff = true;
    next();
  } catch (error) {
    next(error);
  }
};

export default requireStaff;
