CREATE TABLE `admin` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `email` varchar(255) UNIQUE NOT NULL,
  `password` varchar(255) NOT NULL,
  `rem_token` varchar(255) DEFAULT NULL,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The Parent Group (e.g., "Equipment")
CREATE TABLE `category_groups` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `group_name` varchar(100) NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The Individual Filter (e.g., "Dumbbells")
CREATE TABLE `categories` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `group_id` int(11) DEFAULT NULL,
  `name` varchar(100) NOT NULL,
  PRIMARY KEY (`id`),
  CONSTRAINT `fk_cat_group` FOREIGN KEY (`group_id`) REFERENCES `category_groups` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- User Accounts
CREATE TABLE `users` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `email` varchar(255) NOT NULL UNIQUE,
  `password` varchar(255) NOT NULL,
  `stripe_customer_id` VARCHAR(50) NULL, -- Created when user first goes to checkout
  `email_verified` BOOLEAN DEFAULT FALSE,
  `user_type` ENUM('user','staff') NOT NULL DEFAULT 'user', -- 'staff' = owner/team account in the app (NOT the admin panel login)
  `created_at` timestamp DEFAULT current_timestamp(),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- For an existing database, run instead:
-- ALTER TABLE `users` ADD COLUMN `user_type` ENUM('user','staff') NOT NULL DEFAULT 'user' AFTER `email_verified`;
-- UPDATE `users` SET `user_type` = 'staff' WHERE `email` = '<owner-app-email>';

-- Device Tracking (Crucial for Reviewer Auto-Rotate)
CREATE TABLE `user_devices` (
  `user_id` int(11),
  `device_fingerprint` varchar(255) NOT NULL,
  `device_type` enum('android', 'ios', 'web', 'tv') DEFAULT 'web',
  `rem_token` varchar(255),
  `seen_at` timestamp DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  CONSTRAINT `fk_dev_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE `user_devices` ADD UNIQUE(`user_id`, `device_fingerprint`);
ALTER TABLE `user_devices` ADD INDEX `idx_user_sessions` (`user_id`);

CREATE TABLE `user_profiles` (
  `user_id` int(11) NOT NULL,
  `device_fingerprint` varchar(255) NOT NULL,
  `name` varchar(100) DEFAULT NULL,
  `bio` text DEFAULT NULL,
  `avatar_url` varchar(255) DEFAULT NULL,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `fk_profile_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
ALTER TABLE `user_profiles` ADD UNIQUE(`user_id`, `device_fingerprint`);

-- 4. Plans
CREATE TABLE plans (
    `id` INT PRIMARY KEY AUTO_INCREMENT,
    `plan_name` VARCHAR(50) NOT NULL,
    `stripe_price_id` VARCHAR(50) UNIQUE NOT NULL,
    `monthly_price` DECIMAL(10,2) NOT NULL,
    `max_screens` INT NOT NULL DEFAULT 1,
    `is_active` BOOLEAN DEFAULT TRUE,
    `duration_value` INT NOT NULL DEFAULT 1,
    `duration_unit` ENUM('day','week','month','year') NOT NULL DEFAULT 'month'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `user_subscriptions` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `user_id` int(11) NOT NULL,
  `plan_id` int(11) DEFAULT NULL,
  `stripe_sub_id` varchar(100) UNIQUE DEFAULT NULL, -- Store 'sub_xxxx' from Stripe
  `status` enum('incomplete', 'active', 'past_due', 'canceled', 'unpaid', 'trialing') DEFAULT 'incomplete',
  `current_period_end` timestamp NULL DEFAULT NULL,
  `cancel_at_period_end` tinyint(1) DEFAULT 0,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  CONSTRAINT `fk_sub_user_rel` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_sub_plan_rel` FOREIGN KEY (`plan_id`) REFERENCES `plans` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Main floors of the gym
CREATE TABLE `nav_pills` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `name` varchar(100) NOT NULL,
  `active_color` varchar(7) DEFAULT '#FFFFFF',
  `ui_style` enum('grid','list','scroll') DEFAULT 'grid',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Rows on the screen
CREATE TABLE `collections` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `name` varchar(100) NOT NULL,
  `layout_type` enum('horizontal_scroll','vertical_grid','featured_hero') DEFAULT 'horizontal_scroll',
  `aspect_ratio` varchar(10) DEFAULT '16:9',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Junction: Which collections appear under which Nav Pill
CREATE TABLE `nav_pill_collections` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `nav_pill_id` int(11),
  `collection_id` int(11),
  `position` DOUBLE NOT NULL DEFAULT 0.0,
  PRIMARY KEY (`id`),
  UNIQUE KEY `idx_npc_pill_pos` (`nav_pill_id`,`position`),
  CONSTRAINT `fk_npc_pill` FOREIGN KEY (`nav_pill_id`) REFERENCES `nav_pills` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_npc_coll` FOREIGN KEY (`collection_id`) REFERENCES `collections` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Junction: Which workouts are in which collection
CREATE TABLE `collection_modules` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `collection_id` int(11),
  `module_id` int(11),
  `position` DOUBLE NOT NULL DEFAULT 0.0,
  PRIMARY KEY (`id`),
  CONSTRAINT `fk_cm_coll` FOREIGN KEY (`collection_id`) REFERENCES `collections` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_cm_mod` FOREIGN KEY (`module_id`) REFERENCES `modules` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- The workout programs
CREATE TABLE `modules` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `title` varchar(100) NOT NULL,
  `description` text DEFAULT NULL,
  `thumbnail_url` varchar(255) DEFAULT NULL,
  `is_active` tinyint(1) DEFAULT 1,
  `is_free` tinyint(1) DEFAULT 0,
  `created_at` timestamp DEFAULT current_timestamp(),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Content levels: Module -> Syllabus (Weeks) -> Lessons (Videos)
CREATE TABLE `syllabus` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `module_id` int(11),
  `title` varchar(100),
  `position` double NOT NULL DEFAULT 0,
  `workout_instructions` text DEFAULT NULL,
  PRIMARY KEY (`id`),
  CONSTRAINT `fk_syl_mod` FOREIGN KEY (`module_id`) REFERENCES `modules` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `lessons` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `syllabus_id` int(11),
  `title` varchar(100),
  `position` double NOT NULL DEFAULT 0,
  `workout_instructions` text DEFAULT NULL,
  PRIMARY KEY (`id`),
  CONSTRAINT `fk_les_syl` FOREIGN KEY (`syllabus_id`) REFERENCES `syllabus` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `videos` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `lesson_id` int(11),
  `video_provider_id` varchar(50) DEFAULT NULL,
  `thumbnail_url` TEXT,
  `ui_style` enum('horizontal','vertical') DEFAULT 'horizontal',
  PRIMARY KEY (`id`),
  CONSTRAINT `fk_vid_les` FOREIGN KEY (`lesson_id`) REFERENCES `lessons` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE continue_watching (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id INT NOT NULL,
  video_id INT NOT NULL,

  last_position_ms BIGINT UNSIGNED NOT NULL DEFAULT 0,
  total_duration_ms BIGINT UNSIGNED NOT NULL DEFAULT 0,
  is_completed TINYINT(1) NOT NULL DEFAULT 0,

  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

  PRIMARY KEY (id),

  UNIQUE KEY idx_user_video (user_id, video_id),

  KEY idx_user_updated (user_id, updated_at),

  CONSTRAINT fk_cw_user
    FOREIGN KEY (user_id)
    REFERENCES users(id)
    ON DELETE CASCADE,

  CONSTRAINT fk_cw_video
    FOREIGN KEY (video_id)
    REFERENCES videos(id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `module_category_mapping` (
  `module_id` int(11) NOT NULL,
  `category_id` int(11) NOT NULL,
  PRIMARY KEY (`module_id`, `category_id`),
  CONSTRAINT `fk_mapping_module` FOREIGN KEY (`module_id`) REFERENCES `modules` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_mapping_category` FOREIGN KEY (`category_id`) REFERENCES `categories` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `home_page_config` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `nav_pill_id` int(11) DEFAULT NULL,
  `position` DOUBLE NOT NULL DEFAULT 0.0,
  `is_visible` tinyint(1) DEFAULT 1,
  PRIMARY KEY (`id`),
  UNIQUE KEY `idx_home_pos` (`position`),
  CONSTRAINT `fk_home_pill` FOREIGN KEY (`nav_pill_id`) REFERENCES `nav_pills` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============================================================
-- Favourites: modules a user has saved (one row per saved module)
-- ============================================================
CREATE TABLE `user_favourites` (
  `user_id`    int(11) NOT NULL,
  `module_id`  int(11) NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`user_id`, `module_id`),                 -- a module can be saved only once per user
  KEY `idx_fav_user_created` (`user_id`, `created_at`), -- "my favourites", newest first
  KEY `idx_fav_module` (`module_id`),
  CONSTRAINT `fk_fav_user`   FOREIGN KEY (`user_id`)   REFERENCES `users`   (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_fav_module` FOREIGN KEY (`module_id`) REFERENCES `modules` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- ============================================================
-- Comments & replies (YouTube style, 2 levels) on each video
--   parent_id IS NULL      -> top-level comment
--   parent_id = <root id>  -> reply (always points to the top-level comment)
--   reply_to_id            -> the exact comment being answered (shown as "@name")
-- ============================================================
CREATE TABLE `comments` (
  `id`               int UNSIGNED NOT NULL AUTO_INCREMENT,
  `video_id`         int(11) NOT NULL,
  `user_id`          int(11) NOT NULL,
  `parent_id`        int UNSIGNED NULL DEFAULT NULL,
  `reply_to_id`      int UNSIGNED NULL DEFAULT NULL,
  `author_name`      varchar(100) NOT NULL,               -- snapshot of the profile name when posted
  `body`             text NOT NULL,
  `status`           enum('visible','hidden','deleted') NOT NULL DEFAULT 'visible',
  `is_pinned`        tinyint(1) NOT NULL DEFAULT 0,       -- staff only, top-level only
  `staff_hearted`    tinyint(1) NOT NULL DEFAULT 0,       -- staff "heart" on a comment
  `like_count`       int UNSIGNED NOT NULL DEFAULT 0,     -- kept in sync with comment_likes (reaction = 'like')
  `dislike_count`    int UNSIGNED NOT NULL DEFAULT 0,     -- kept in sync with comment_likes (reaction = 'dislike')
  `reply_count`      int UNSIGNED NOT NULL DEFAULT 0,     -- top-level only
  `staff_replied_at` timestamp NULL DEFAULT NULL,         -- top-level only: set when staff replies
  `edited_at`        timestamp NULL DEFAULT NULL,
  `created_at`       timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_c_video_feed`  (`video_id`, `parent_id`, `is_pinned`, `id`),          -- top-level list of a video
  KEY `idx_c_replies`     (`parent_id`, `id`),                                    -- replies of a comment
  KEY `idx_c_unanswered`  (`parent_id`, `staff_replied_at`, `id`),                -- staff "unanswered" list
  KEY `idx_c_user`        (`user_id`),
  CONSTRAINT `fk_c_video`  FOREIGN KEY (`video_id`)    REFERENCES `videos`   (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_c_user`   FOREIGN KEY (`user_id`)     REFERENCES `users`    (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_c_parent` FOREIGN KEY (`parent_id`)   REFERENCES `comments` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_c_reply`  FOREIGN KEY (`reply_to_id`) REFERENCES `comments` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One reaction (like OR dislike) per user per comment (works for comments and replies)
-- Existing databases:
--   ALTER TABLE comment_likes ADD COLUMN reaction ENUM('like','dislike') NOT NULL DEFAULT 'like' AFTER user_id;
--   ALTER TABLE comments ADD COLUMN dislike_count INT UNSIGNED NOT NULL DEFAULT 0 AFTER like_count;
CREATE TABLE `comment_likes` (
  `comment_id` int UNSIGNED NOT NULL,
  `user_id`    int(11) NOT NULL,
  `reaction`   enum('like','dislike') NOT NULL DEFAULT 'like',
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`comment_id`, `user_id`),
  KEY `idx_cl_user` (`user_id`),
  CONSTRAINT `fk_cl_comment` FOREIGN KEY (`comment_id`) REFERENCES `comments` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_cl_user`    FOREIGN KEY (`user_id`)    REFERENCES `users`    (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;


-- ============================================================
-- External links (seminars, webinars, events, resources, ...)
--   name     -> display name, e.g. "Spring Nutrition Seminar"
--   url      -> must be an https:// link
-- ============================================================
CREATE TABLE `links` (
  `id`         int(11) NOT NULL AUTO_INCREMENT,
  `name`       varchar(150) NOT NULL,
  `url`        varchar(2048) NOT NULL,
  `is_active`  tinyint(1) NOT NULL DEFAULT 1,
  `position`   DOUBLE NOT NULL DEFAULT 0.0,                -- manual ordering
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_links_active_pos` (`is_active`, `position`)     -- "active links, in order"
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Example:
-- INSERT INTO `links` (`name`, `url`) VALUES ('Spring Nutrition Seminar', 'https://zoom.us/j/123456789');
