import dbConnectionPromise from "../config/db.js";
import logger from "../libs/logger.js";
import {
  IDENTIFIER
} from "../config/env.js";
import { Vimeo } from '@vimeo/vimeo';
import {
  handleValidationErrors,
  createError
} from "../utils/validationHelper.js";
import {
  asyncHandler,
  sendSuccess,
  getCursorPaginationParams,
  sendCursorPaginatedResponse
} from '../utils/paginationHelper.js';

import { getOrSetCache, clearCache } from "../utils/cache.js";
import { isReviewer } from "../utils/authHelper.js";

const vimeoClient = new Vimeo(null, null, IDENTIFIER);

// ... (fetchVimeoVideoData omitted for brevity in the tool call, but I will provide the full block in the replace)

const fetchVimeoVideoData = async (videoId) => {
  return new Promise((resolve, reject) => {
    vimeoClient.request({
      method: 'GET',
      path: `/videos/${videoId}`,
      query: {
        fields: 'files,duration'
      }
    }, function (error, body) {
      if (error) {
        logger.error('Error fetching video data from Vimeo:', error);
        return resolve({
          isSuccess: true,
          data: { id: videoId, files: [], duration: "" }
        });
      }

      if (!body.files || body.files.length === 0) {
        return resolve({
          isSuccess: true,
          data: { id: videoId, files: [], duration: "" }
        });
      }

      const videoFiles = body.files.map(file => ({
        quality: file.rendition === "adaptive" ? 'hls' : file.rendition?.replace('p', ''),
        link: file.link
      }));

      resolve({
        isSuccess: true,
        data: {
          id: videoId,
          files: videoFiles,
          duration: body?.duration
          // thumbnail: body?.pictures?.base_link
        }
      });
    });
  });
};

export const get_search_data = asyncHandler(async (req, res) => {
  handleValidationErrors(req);

  const { limit, cursor } = getCursorPaginationParams(req.query);
  const term = req.query.term || "";

  const db = await dbConnectionPromise;

  const cacheKey = `cache:/api/v1/users/search:term=${term}:limit=${limit}:cursor=${cursor || 'start'}`;

  const result = await getOrSetCache(cacheKey, async () => {
    let whereConditions = ["m.is_active = 1"];
    let queryParams = [];

    if (term) {
      whereConditions.push("(m.title LIKE ? OR m.description LIKE ?)");
      queryParams.push(`%${term}%`, `%${term}%`);
    }

    if (cursor) {
      whereConditions.push("m.id < ?");
      queryParams.push(cursor);
    }

    const whereClause = `WHERE ${whereConditions.join(" AND ")}`;

    const dataQuery = `
      SELECT m.id, m.title, m.description, m.thumbnail_url, m.is_free,
             (SELECT GROUP_CONCAT(c.name SEPARATOR ', ') FROM module_category_mapping mcm JOIN categories c ON mcm.category_id = c.id WHERE mcm.module_id = m.id) AS categories
      FROM modules AS m
      ${whereClause}
      ORDER BY m.id DESC
      LIMIT ?
    `;

    queryParams.push(limit + 1);

    const [modules] = await db.query(dataQuery, queryParams);

    if (modules.length === 0) {
      return { data: [], nextCursor: null, hasMore: false };
    }

    const hasMore = modules.length > limit;
    const data = hasMore ? modules.slice(0, limit) : modules;
    const nextCursor = hasMore ? data[data.length - 1].id : null;

    return { data, nextCursor, hasMore };
  });

  return sendCursorPaginatedResponse(res, result.data, { nextCursor: result.nextCursor, hasMore: result.hasMore });
});

export const get_home_data = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { limit, cursor } = getCursorPaginationParams(req.query);
  const db = await dbConnectionPromise;

  const cacheKey = `cache:/api/v1/users/home:limit=${limit}:cursor=${cursor || 'start'}`;

  const result = await getOrSetCache(cacheKey, async () => {
    // 1. Fetch Nav Pills & Filters (Parallel)
    const [navPills, filterRows] = await Promise.all([
      db.query(`SELECT np.id, np.name, np.active_color, np.ui_style 
                FROM home_page_config hpc 
                JOIN nav_pills np ON hpc.nav_pill_id = np.id 
                WHERE hpc.is_visible = true ORDER BY hpc.position ASC`),
      db.query(`SELECT cg.id as group_id, cg.group_name, c.id as cat_id, c.name as cat_name 
                FROM category_groups cg 
                LEFT JOIN categories c ON cg.id = c.group_id ORDER BY cg.id ASC`)
    ]);

    // 2. Transform Filters
    const filter_array = filterRows[0].reduce((acc, row) => {
      if (!row.group_id) return acc;
      let group = acc.find(g => g.id === row.group_id);
      if (!group) {
        group = { id: row.group_id, name: row.group_name, categories: [] };
        acc.push(group);
      }
      if (row.cat_id) group.categories.push({ id: row.cat_id, name: row.cat_name });
      return acc;
    }, []);

    // 3. OPTIMIZATION: Fetch Initial Content for the FIRST Nav Pill (Paginated)
    let initial_data = null;
    if (navPills[0].length > 0) {
      const firstPillId = navPills[0][0].id;
      const { sections, nextCursor, hasMore } = await fetch_pill_collections_optimized(firstPillId, db, limit, cursor);
      initial_data = {
        nav_pill_id: parseInt(firstPillId),
        sections,
        nextCursor,
        hasMore
      };
    }

    return { 
      navigation_pills: navPills[0], 
      filter_array,
      initial_data 
    };
  });

  return sendSuccess(res, result);
});

// Internal helper to avoid code duplication with cursor support
const fetch_pill_collections_optimized = async (nav_pill_id, db, limit = 5, cursor = null, moduleLimit = 5) => {
  // 1. Get Collections for this Pill with pagination
  let collectionQuery = `
    SELECT c.id, c.name, c.layout_type, c.aspect_ratio, npc.position
    FROM nav_pill_collections npc
    JOIN collections c ON npc.collection_id = c.id
    WHERE npc.nav_pill_id = ?
  `;
  let queryParams = [nav_pill_id];

  if (cursor !== null) {
    collectionQuery += ` AND npc.position > ?`;
    queryParams.push(cursor);
  }

  collectionQuery += ` ORDER BY npc.position ASC LIMIT ?`;
  queryParams.push(limit + 1);

  const [collections] = await db.query(collectionQuery, queryParams);

  if (collections.length === 0) return { sections: [], nextCursor: null, hasMore: false };

  const hasMore = collections.length > limit;
  const finalCollections = hasMore ? collections.slice(0, limit) : collections;
  const nextCursor = hasMore ? finalCollections[finalCollections.length - 1].position : null;

  const collectionIds = finalCollections.map(c => c.id);

  // 2. Fetch modules for each collection (fetch moduleLimit + 1 to determine if 'hasMore' is true)
  const [moduleRows] = await db.query(`
    SELECT * FROM (
      SELECT 
        m.id, m.title, m.thumbnail_url, m.is_free, cm.collection_id, cm.position,
        ROW_NUMBER() OVER (PARTITION BY cm.collection_id ORDER BY cm.position ASC) as rank_count
      FROM collection_modules cm
      JOIN modules m ON cm.module_id = m.id
      WHERE cm.collection_id IN (?) AND m.is_active = 1
    ) AS ranked_modules
    WHERE rank_count <= ?
  `, [collectionIds, moduleLimit + 1]);

  // 3. Map and attach pagination metadata to each collection
  const sections = finalCollections.map(col => {
    const allModules = moduleRows.filter(m => m.collection_id === col.id);
    const hasMoreModules = allModules.length > moduleLimit;
    const modules = hasMoreModules ? allModules.slice(0, moduleLimit) : allModules;
    
    return {
      ...col,
      modules: modules.map(m => ({
        ...m,
        rank_count: m.rank_count
      })),
      nextCursor: hasMoreModules ? modules[modules.length - 1].position : null,
      hasMore: hasMoreModules
    };
  });

  return { sections, nextCursor, hasMore };
};

export const get_nav_pill_collections = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { nav_pill_id } = req.params;
  const { limit = 5, cursor } = getCursorPaginationParams(req.query);
  const db = await dbConnectionPromise;
  
  const cacheKey = `cache:/api/v1/users/nav-pill/${nav_pill_id}:limit=${limit}:cursor=${cursor || 'start'}`;

  const result = await getOrSetCache(cacheKey, async () => {
    const fetchResult = await fetch_pill_collections_optimized(nav_pill_id, db, limit, cursor);
    return {
      nav_pill_id: parseInt(nav_pill_id),
      sections: fetchResult.sections,
      nextCursor: fetchResult.nextCursor,
      hasMore: fetchResult.hasMore
    };
  });

  return sendSuccess(res, { initial_data: result });
});

export const get_section_content = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { section_id } = req.params;
  const { limit } = getCursorPaginationParams(req.query);
  const { category_id, cursor: rawCursor } = req.query; // getCursorPaginationParams doesn't return category_id, so read it directly
  const db = await dbConnectionPromise;

  // collection_modules is paginated by its own `position` (double), while
  // module_category_mapping has no ordering column of its own, so it's
  // paginated by module id instead. When both sources are in play we can't
  // share a single cursor value, so the cursor becomes a small composite
  // JSON object: { c: <collection position cursor>, m: <module id cursor> }.
  let collectionCursor = null;
  let categoryCursor = null;

  if (rawCursor) {
    if (category_id) {
      try {
        const parsed = JSON.parse(rawCursor);
        collectionCursor = parsed.c != null ? parseInt(parsed.c) : null;
        categoryCursor = parsed.m != null ? parseInt(parsed.m) : null;
      } catch {
        // First request into the category branch after a plain numeric
        // cursor (or a malformed value) - ignore rather than error.
        collectionCursor = null;
        categoryCursor = null;
      }
    } else {
      const asInt = parseInt(rawCursor);
      collectionCursor = Number.isNaN(asInt) ? null : asInt;
    }
  }

  const cacheKey = `cache:/api/v1/users/section/${section_id}:limit=${limit}:cursor=${rawCursor || 'start'}:cat=${category_id || 'none'}`;

  const result = await getOrSetCache(cacheKey, async () => {
    // 1. Fetch Collection Metadata (best-effort). A section_id that matches
    // no collection is no longer a hard error as long as category_id is
    // also supplied - in that case we still return the category results.
    const [[collectionRow]] = await db.query(`
      SELECT id, name, layout_type
      FROM collections
      WHERE id = ?
    `, [section_id]);

    if (!collectionRow && !category_id) return null;

    const collection = collectionRow || { id: parseInt(section_id), name: null, layout_type: null };

    // 2. Fetch modules from collection_modules ONLY - no category join here.
    let collectionRows = [];
    if (collectionRow) {
      collectionRows = await fetchCollectionModules(db, section_id, collectionCursor, limit);
    }

    // 3. Fetch modules from module_category_mapping ONLY - a fully separate query.
    let categoryRows = [];
    if (category_id) {
      categoryRows = await fetchCategoryModules(db, category_id, categoryCursor, limit);
    }

    // 4. Union the two sources (de-duplicated by module id, collection results first).
    const hasMoreCollection = collectionRows.length > limit;
    const hasMoreCategory = categoryRows.length > limit;

    const pageCollection = hasMoreCollection ? collectionRows.slice(0, limit) : collectionRows;
    const pageCategory = hasMoreCategory ? categoryRows.slice(0, limit) : categoryRows;

    const seenIds = new Set(pageCollection.map((row) => row.id));
    const pageCategoryUnique = pageCategory.filter((row) => !seenIds.has(row.id));
    const page = [...pageCollection, ...pageCategoryUnique].slice(0, limit);

    const hasMore = hasMoreCollection || hasMoreCategory;

    const nextCollectionCursor = pageCollection.length
      ? pageCollection[pageCollection.length - 1].position
      : collectionCursor;
    const nextCategoryCursor = pageCategory.length
      ? pageCategory[pageCategory.length - 1].position
      : categoryCursor;

    const nextCursor = hasMore
      ? (category_id ? JSON.stringify({ c: nextCollectionCursor, m: nextCategoryCursor }) : nextCollectionCursor)
      : null;

    return {
      sections: [
        {
          ...collection,
          modules: page.map((row, index) => ({
            ...row,
            rank_count: index + 1
          })),
          nextCursor,
          hasMore
        }
      ]
    };
  });

  if (!result) return res.status(404).json({ message: "Section not found" });

  // 5. Return in the exact same format as Home Page Collections
  return sendSuccess(res, { initial_data: result });
});

// Fetch modules linked to a collection via collection_modules, ordered/paginated by position.
const fetchCollectionModules = async (db, section_id, cursor, limit) => {
  let query = `
    SELECT m.id, m.title, m.thumbnail_url, m.is_free, cm.collection_id, cm.position
    FROM collection_modules cm
    JOIN modules m ON cm.module_id = m.id
    WHERE cm.collection_id = ? AND m.is_active = 1
  `;
  const params = [section_id];

  if (cursor) {
    query += ` AND cm.position > ?`;
    params.push(cursor);
  }

  query += ` ORDER BY cm.position ASC LIMIT ?`;
  params.push(limit + 1);

  const [rows] = await db.query(query, params);
  return rows;
};

// Fetch modules linked to a category via module_category_mapping, ordered/paginated by module id.
const fetchCategoryModules = async (db, category_id, cursor, limit) => {
  let query = `
    SELECT m.id, m.title, m.thumbnail_url, m.is_free, mc.category_id, m.id AS position
    FROM module_category_mapping mc
    JOIN modules m ON mc.module_id = m.id
    WHERE mc.category_id = ? AND m.is_active = 1
  `;
  const params = [category_id];

  if (cursor) {
    query += ` AND m.id > ?`;
    params.push(cursor);
  }

  query += ` ORDER BY m.id ASC LIMIT ?`;
  params.push(limit + 1);

  const [rows] = await db.query(query, params);
  return rows;
};

export const getModuleDetails = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { module_id } = req.params;
  const db = await dbConnectionPromise;
  const cacheKey = `cache:/api/v1/users/modules-lessons/${module_id}:details`;

  const result = await getOrSetCache(cacheKey, async () => {
    const [[moduleDetails]] = await db.query(
      `SELECT 
        m.id, 
        m.title, 
        m.description, 
        m.thumbnail_url, 
        m.is_free,
        (
          SELECT COUNT(v.id) 
          FROM videos v 
          JOIN lessons l ON v.lesson_id = l.id 
          JOIN syllabus s ON l.syllabus_id = s.id 
          WHERE s.module_id = m.id
        ) AS videos_count,
        (SELECT COUNT(*) FROM syllabus s WHERE s.module_id = m.id) AS syllabus_count,
        (SELECT COUNT(*) FROM syllabus s WHERE s.module_id = m.id AND s.title IS NOT NULL) AS titled_syllabus_count,
        (
          SELECT COUNT(*)
          FROM lessons l
          JOIN syllabus s ON l.syllabus_id = s.id
          WHERE s.module_id = m.id
        ) AS lessons_count,
        (
          SELECT COUNT(*)
          FROM lessons l
          JOIN syllabus s ON l.syllabus_id = s.id
          WHERE s.module_id = m.id AND l.title IS NOT NULL
        ) AS titled_lessons_count
      FROM modules m
      WHERE m.id = ? AND m.is_active = 1
      LIMIT 1`,
      [module_id]
    );

    if (!moduleDetails) return null;

    const {
      syllabus_count,
      titled_syllabus_count,
      lessons_count,
      titled_lessons_count,
      ...details
    } = moduleDetails;

    // Freemium modules hold a single untitled syllabus -> lesson -> video chain
    const freemium = Number(syllabus_count) === 1
      && Number(lessons_count) === 1
      && Number(titled_syllabus_count) === 0
      && Number(titled_lessons_count) === 0 ? 1 : 0;

    return {
      ...details,
      videos_count: Number(details.videos_count || 0),
      freemium
    };
  });

  if (!result) {
    throw createError("Module not found", 404);
  }

  return sendSuccess(res, result);
});

export const get_free_module_video = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { module_id } = req.params;
  const db = await dbConnectionPromise;

  // A free module holds a single syllabus -> lesson -> video chain; take the first video
  const [[video]] = await db.query(`
    SELECT v.video_provider_id, v.ui_style, v.thumbnail_url
    FROM modules m
    JOIN syllabus s ON s.module_id = m.id
    JOIN lessons l ON l.syllabus_id = s.id
    JOIN videos v ON v.lesson_id = l.id
    WHERE m.id = ? AND m.is_free = 1 AND m.is_active = 1
    ORDER BY s.position ASC, l.position ASC
    LIMIT 1
  `, [module_id]);

  if (!video) throw createError("Free module video not found", 404);

  const cacheKey = `vimeo:${video.video_provider_id}`;
  const videoData = await getOrSetCache(cacheKey, async () => {
    const vimeoResponse = await fetchVimeoVideoData(video.video_provider_id);
    return vimeoResponse?.data || null;
  }, 86400 * 7); // Cache vimeo data for 7 days

  return sendSuccess(res, {
    ...videoData,
    ui_style: video.ui_style,
    thumbnail: video.thumbnail_url
  });
});

export const getModulesLessonsData = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { module_id } = req.params;
  const { limit, cursor } = getCursorPaginationParams(req.query);
  const { syllabus_id } = req.query;
  const user_id = req.user?.id;
  const db = await dbConnectionPromise;

  // 1. Fetch Module info, User Email & User Subscription in parallel
  const [moduleRows, userRows, subRows] = await Promise.all([
    db.query(`SELECT id, title, description, thumbnail_url, is_free FROM modules WHERE id = ? AND is_active = 1`, [module_id]),
    user_id ? db.query(`SELECT email FROM users WHERE id = ?`, [user_id]) : [[]],
    user_id ? db.query(
      `SELECT status, current_period_end FROM user_subscriptions WHERE user_id = ? AND status IN ('active', 'trialing') AND current_period_end > NOW() LIMIT 1`, 
      [user_id]
    ) : [[]]
  ]);

  const moduleInfo = moduleRows[0][0];
  if (!moduleInfo) throw createError("Module not found", 404);

  const email = userRows[0]?.[0]?.email;
  const isUserReviewer = isReviewer(email);
  const hasActiveSub = subRows[0].length > 0;
  
  const hasAccess = moduleInfo.is_free === 1 || hasActiveSub || isUserReviewer;

  const cacheKey = `cache:/api/v1/users/modules-lessons/${module_id}:limit=${limit}:cursor=${cursor || 'start'}:syllabus=${syllabus_id || 'all'}:access=${hasAccess}:rev=${isUserReviewer}:user=${user_id || 'anon'}`;

  const result = await getOrSetCache(cacheKey, async () => {
    // 2. Optimized: Fetch all syllabus and their top lessons with continue watching progress in ONE query
    let query = `
      SELECT * FROM (
        SELECT 
          s.id as syllabus_id, s.title as syllabus_title, s.workout_instructions as syllabus_workout_instructions, s.position as s_position,
          l.id as lesson_id, l.title as lesson_title, l.workout_instructions as lesson_workout_instructions, l.position as l_position, 
          v.video_provider_id, v.ui_style, cw.last_position_ms, cw.video_id, cw.is_completed,
          ROW_NUMBER() OVER (PARTITION BY s.id ORDER BY l.position ASC) as lesson_rank
        FROM syllabus s
        LEFT JOIN lessons l ON s.id = l.syllabus_id
        LEFT JOIN videos v ON l.id = v.lesson_id
        LEFT JOIN continue_watching cw ON v.id = cw.video_id AND cw.user_id = ?
        WHERE s.module_id = ?
    `;
    
    const queryParams = [user_id || 0, module_id];
    
    if (syllabus_id) {
      query += " AND s.id = ?";
      queryParams.push(syllabus_id);
    }
    
    if (cursor) {
      query += " AND l.position > (SELECT position FROM lessons WHERE id = ?)";
      queryParams.push(cursor);
    }
    
    query += `
      ) AS ranked_content
      WHERE lesson_rank <= ?
      ORDER BY s_position ASC, l_position ASC
    `;
    queryParams.push(limit + 1);

    const [rows] = await db.query(query, queryParams);

    // 3. Transform flat rows into nested JSON
    const syllabus = rows.reduce((acc, row) => {
      let s = acc.find(item => item.id === row.syllabus_id);
      if (!s) {
        s = { 
          id: row.syllabus_id, 
          title: row.syllabus_title, 
          workout_instructions: row.syllabus_workout_instructions,
          lessons: [], 
          hasMore: false, 
          nextCursor: null 
        };
        acc.push(s);
      }
      
      if (row.lesson_id) {
        if (s.lessons.length < limit) {
          const lesson = { 
            id: row.lesson_id, 
            title: row.lesson_title,
            workout_instructions: row.lesson_workout_instructions
          };
          
          // Only provide video and continue watching data if user has access
          if (hasAccess) {
            lesson.video_id = row.video_id;
            lesson.video_provider_id = row.video_provider_id;
            lesson.ui_style = row.ui_style;
            lesson.last_position_ms = row.last_position_ms !== null ? Number(row.last_position_ms) : 0;
            lesson.is_completed = row.is_completed !== null ? Boolean(row.is_completed) : false;
          }

          s.lessons.push(lesson);
          s.nextCursor = row.lesson_id;
        } else {
          s.hasMore = true;
        }
      }
      return acc;
    }, []);

    syllabus.forEach(s => {
      if (!s.hasMore) s.nextCursor = null;
    });

    return { module: moduleInfo, syllabus, hasAccess, is_reviewer: isUserReviewer };
  });

  return sendSuccess(res, result);
});

export const get_lesson_data = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const { video_provider_id, ui_style } = req.params;
  const user_id = req.user?.id;
  const db = await dbConnectionPromise;

  // 1. Check if the module containing this video is free and get thumbnail
  const [[accessInfo]] = await db.query(`
    SELECT m.is_free, v.thumbnail_url, cw.last_position_ms 
    FROM videos v
    JOIN lessons l ON v.lesson_id = l.id
    JOIN syllabus s ON l.syllabus_id = s.id
    JOIN modules m ON s.module_id = m.id
    LEFT JOIN continue_watching cw ON v.id = cw.video_id
    WHERE v.video_provider_id = ? AND m.is_active = 1
    LIMIT 1
  `, [video_provider_id]);

  if (!accessInfo) throw createError("Lesson not found", 404);

  // 2. If not free, check user subscription or reviewer status
  if (accessInfo.is_free !== 1) {
    if (!user_id) throw createError("Subscription required", 403);

    const [[user]] = await db.query(`SELECT email FROM users WHERE id = ?`, [user_id]);
    const isUserReviewer = isReviewer(user?.email);

    if (!isUserReviewer) {
      const [[subscription]] = await db.query(
        `SELECT status FROM user_subscriptions 
         WHERE user_id = ? AND status IN ('active', 'trialing') 
         AND current_period_end > NOW() LIMIT 1`,
        [user_id]
      );

      if (!subscription) throw createError("Active subscription required", 403);
    }
  }

  const cacheKey = `vimeo:${video_provider_id}`;
  const videoData = await getOrSetCache(cacheKey, async () => {
    const vimeoResponse = await fetchVimeoVideoData(video_provider_id);
    return vimeoResponse?.data || null;
  }, 86400 * 7); // Cache vimeo data for 7 days

  return sendSuccess(res, { 
    ...videoData, 
    ui_style,
    thumbnail: accessInfo?.thumbnail_url,
    watch_time: accessInfo?.last_position_ms
  });
});

export const getPlans = asyncHandler(async (req, res) => {
  const db = await dbConnectionPromise;
  const cacheKey = "cache:/api/v1/users/plans";

  const plans = await getOrSetCache(cacheKey, async () => {
    const [data] = await db.query(
      "SELECT id, plan_name, monthly_price, duration_value, duration_unit FROM plans WHERE is_active = 1 ORDER BY id ASC"
    );
    return data;
  });

  return sendSuccess(res, plans);
});

// Active links (seminars, events, ...) ordered by position, cursor-paginated.
// cursor = position of the last item of the previous page.
export const get_links = asyncHandler(async (req, res) => {
  handleValidationErrors(req);

  const { limit } = getCursorPaginationParams(req.query);
  const cursor = req.query.cursor ?? null; // position is a DOUBLE, so don't parseInt it
  const db = await dbConnectionPromise;

  const [rows] = cursor !== null
    ? await db.query(
        "SELECT name, url, position FROM links WHERE is_active = 1 AND position > ? ORDER BY position ASC LIMIT ?",
        [cursor, limit + 1]
      )
    : await db.query(
        "SELECT name, url, position FROM links WHERE is_active = 1 ORDER BY position ASC LIMIT ?",
        [limit + 1]
      );

  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? data[data.length - 1].position : null;

  return sendCursorPaginatedResponse(res, data, { nextCursor, hasMore });
});

export const get_latest_subscription = asyncHandler(async (req, res) => {
  const user_id = req.user.id;

  const db = await dbConnectionPromise;
  const [[subscription]] = await db.query(
    `SELECT us.stripe_sub_id as sub_id, us.status, p.plan_name as plan, 
     p.monthly_price as amount, p.duration_value as plan_duration_value, p.duration_unit as plan_duration_type, us.current_period_end as expiry, p.max_screens as max_devices
     FROM user_subscriptions us
     JOIN plans p ON us.plan_id = p.id
     WHERE us.user_id = ? 
     ORDER BY us.id DESC LIMIT 1`,
    [user_id]
  );

  return sendSuccess(res, { 
    subscription: subscription || null 
  });
});

/**
 * Update continue watching progress (last_position_ms in milliseconds) for a video (Upsert)
 */
export const update_continue_watching = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const user_id = req.user?.id;
  if (!user_id) throw createError("Unauthorized", 401);

  const {
    video_provider_id,
    last_position_ms,
    total_duration_ms
  } = req.body;

  const posMs = last_position_ms !== undefined && last_position_ms !== null ? Math.round(Number(last_position_ms)) : 0;
  const durMs = total_duration_ms !== undefined && total_duration_ms !== null ? Math.round(Number(total_duration_ms)) : 0;

  if (posMs > durMs) {
    throw createError("invalid timing", 400);
  }

  const db = await dbConnectionPromise;
  let targetVideoId = null;

  if (!targetVideoId && video_provider_id) {
    const [[v]] = await db.query(
      "SELECT id FROM videos WHERE video_provider_id = ? LIMIT 1",
      [video_provider_id]
    );
    if (!v) throw createError("Video not found", 404);
    targetVideoId = v.id;
  }

  if (!targetVideoId) {
    throw createError("video_id or video_provider_id is required", 400);
  }

  // Automatically mark completed if >= 95% watched or explicitly set
  let completed = 0;
  if (!completed && durMs > 0 && posMs >= durMs * 0.95) {
    completed = 1;
  }

  await db.query(`
    INSERT INTO continue_watching (user_id, video_id, last_position_ms, total_duration_ms, is_completed, updated_at)
    VALUES (?, ?, ?, ?, ?, NOW())
    ON DUPLICATE KEY UPDATE 
      last_position_ms = VALUES(last_position_ms),
      total_duration_ms = IF(VALUES(total_duration_ms) > 0, VALUES(total_duration_ms), total_duration_ms),
      is_completed = VALUES(is_completed),
      updated_at = NOW()
  `, [user_id, targetVideoId, posMs, durMs, completed]);

  await clearCache(`continue_watching:${user_id}`);

  return sendSuccess(res, "Continue watching progress updated successfully");
});

export const save_continue_watching = update_continue_watching;

/**
 * Delete a continue watching record by id for the current user
 */
export const delete_continue_watching_by_id = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const user_id = req.user?.id;
  if (!user_id) throw createError("Unauthorized", 401);

  const { id } = req.params;
  const db = await dbConnectionPromise;

  const [result] = await db.query(
    "DELETE FROM continue_watching WHERE id = ? AND user_id = ?",
    [id, user_id]
  );

  if (!result.affectedRows) {
    throw createError("Continue watching record not found", 404);
  }

  await clearCache(`continue_watching:${user_id}`);

  return sendSuccess(res, "Continue watching record deleted successfully");
});

/**
 * Get paginated list of continue watching videos for the current user (includes id, video_id, thumbnail, lesson_title, module_id)
 */
export const get_continue_watching_list = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const user_id = req.user?.id;
  if (!user_id) throw createError("Unauthorized", 401);

  const { limit, cursor } = getCursorPaginationParams(req.query);
  const db = await dbConnectionPromise;

  let query = `
    SELECT 
      cw.id,
      cw.video_id,
      v.video_provider_id,
      v.thumbnail_url as thumbnail,
      v.ui_style,
      l.title as lesson_title,
      m.is_free,
      cw.last_position_ms,
      cw.total_duration_ms,
      cw.is_completed
    FROM continue_watching cw
    JOIN videos v ON cw.video_id = v.id
    JOIN lessons l ON v.lesson_id = l.id
    JOIN syllabus s ON l.syllabus_id = s.id
    JOIN modules m ON s.module_id = m.id
    WHERE cw.user_id = ? AND m.is_active = 1
  `;

  const queryParams = [user_id];

  if (cursor) {
    query += ` AND cw.updated_at < (SELECT updated_at FROM continue_watching WHERE id = ?)`;
    queryParams.push(cursor);
  }

  query += ` ORDER BY cw.updated_at DESC LIMIT ?`;
  queryParams.push(limit + 1);

  const [rows] = await db.query(query, queryParams);

  if (!rows || !rows.length) {
    return sendCursorPaginatedResponse(res, [], { nextCursor: null, hasMore: false });
  }

  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? data[data.length - 1].id : null;

  return sendCursorPaginatedResponse(res, data, { nextCursor, hasMore });
});

/**
 * Get continue watching details for a single video (including Vimeo video link, table details, and module_id)
 */
export const get_continue_watching_by_id = asyncHandler(async (req, res) => {
  handleValidationErrors(req);
  const user_id = req.user?.id;
  if (!user_id) throw createError("Unauthorized", 401);

  const { video_id } = req.params;
  const db = await dbConnectionPromise;

  // 1. Fetch continue watching record with video, lesson, and module info
  let [[cw]] = await db.query(`
    SELECT 
      cw.video_id,
      cw.last_position_ms,
      cw.total_duration_ms,
      cw.is_completed,
      cw.updated_at,
      v.video_provider_id,
      v.thumbnail_url as thumbnail,
      v.ui_style,
      l.title as lesson_title,
      l.workout_instructions,
      m.id as module_id,
      m.is_free
    FROM continue_watching cw
    JOIN videos v ON cw.video_id = v.id
    JOIN lessons l ON v.lesson_id = l.id
    JOIN syllabus s ON l.syllabus_id = s.id
    JOIN modules m ON s.module_id = m.id
    WHERE cw.user_id = ? AND (cw.video_id = ? OR v.video_provider_id = ?)
    LIMIT 1
  `, [user_id, video_id, video_id]);

  // If no continue watching record exists, fallback to video table details
  if (!cw) {
    const [[videoDetails]] = await db.query(`
      SELECT 
        v.id as video_id,
        v.video_provider_id,
        v.thumbnail_url as thumbnail,
        v.ui_style,
        l.title as lesson_title,
        l.workout_instructions,
        m.id as module_id,
        m.is_free
      FROM videos v
      JOIN lessons l ON v.lesson_id = l.id
      JOIN syllabus s ON l.syllabus_id = s.id
      JOIN modules m ON s.module_id = m.id
      WHERE (v.id = ? OR v.video_provider_id = ?) AND m.is_active = 1
      LIMIT 1
    `, [video_id, video_id]);

    if (!videoDetails) {
      throw createError("Video not found", 404);
    }

    cw = {
      ...videoDetails,
      id: null,
      last_position_ms: 0,
      total_duration_ms: 0,
      is_completed: 0,
      updated_at: null
    };
  }

  // 2. Check access permission if module is not free
  if (cw.is_free !== 1) {
    const [[user]] = await db.query(`SELECT email FROM users WHERE id = ?`, [user_id]);
    const isUserReviewer = isReviewer(user?.email);

    if (!isUserReviewer) {
      const [[subscription]] = await db.query(
        `SELECT status FROM user_subscriptions 
         WHERE user_id = ? AND status IN ('active', 'trialing') 
         AND current_period_end > NOW() LIMIT 1`,
        [user_id]
      );

      if (!subscription) throw createError("Active subscription required", 403);
    }
  }

  // 3. Fetch Vimeo video links and playback details
  const cacheKey = `vimeo:${cw.video_provider_id}`;
  const videoData = await getOrSetCache(cacheKey, async () => {
    const vimeoResponse = await fetchVimeoVideoData(cw.video_provider_id);
    return vimeoResponse?.data || null;
  }, 86400 * 7); // Cache vimeo data for 7 days

  return sendSuccess(res, {
    ...videoData,
    id: cw.id,
    video_id: cw.video_id,
    video_provider_id: cw.video_provider_id,
    thumbnail: cw.thumbnail,
    ui_style: cw.ui_style,
    lesson_id: cw.lesson_id,
    lesson_title: cw.lesson_title,
    workout_instructions: cw.workout_instructions,
    module_id: cw.module_id,
    last_position_ms: Number(cw.last_position_ms || 0),
    total_duration_ms: Number(cw.total_duration_ms || 0),
    is_completed: Boolean(cw.is_completed)
  });
});
