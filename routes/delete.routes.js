import { Router } from "express";

import { userAccount } from "../controllers/delete.controllers.js";
import authMiddleware from "../middleware/auth.middleware.js";
import authorizeRoles from "../middleware/role.middleware.js";
import { UserRole } from "../utils/enums.js";

const deleteRouter = Router();

// USER tokens only: an admin-panel token carries an admin.id, not a users.id
deleteRouter.delete("/user", authMiddleware, authorizeRoles(UserRole.USER), userAccount);

export default deleteRouter;