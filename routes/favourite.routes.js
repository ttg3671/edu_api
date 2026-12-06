import { Router } from "express";

import {
  listFavourites,
  getFavouriteStatus,
  addFavourite,
  removeFavourite
} from "../controllers/favourite.controllers.js";
import { favouriteValidator } from "../validators/favourite.validators.js";

import authMiddleware from "../middleware/auth.middleware.js";
import authorizeRoles from "../middleware/role.middleware.js";
import { UserRole } from "../utils/enums.js";

const favouriteRouter = Router();

// All favourites routes are for signed-in app users
favouriteRouter.use(authMiddleware, authorizeRoles(UserRole.USER));

// List my favourite modules (cursor paginated)
favouriteRouter.get("/", favouriteValidator.list, listFavourites);

// Is this module one of my favourites?
favouriteRouter.get("/:module_id", favouriteValidator.byModule, getFavouriteStatus);

// Save a module
favouriteRouter.post("/:module_id", favouriteValidator.byModule, addFavourite);

// Remove a module
favouriteRouter.delete("/:module_id", favouriteValidator.byModule, removeFavourite);

export default favouriteRouter;
