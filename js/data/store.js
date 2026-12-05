/* ============================================================
   data/store.js — 数据仓库 + 本机持久化
   ------------------------------------------------------------
   存储策略（保持与旧版本 key 一致，升级不丢数据）：
     1) 首选 IndexedDB（容量大、异步）
     2) 受限环境（file:// / 隐私模式）退回 localStorage
     3) 都失败时明确提示本机存储不可用

   分组模型（v5）：
     groups: [{ id, name }]        用户自建分组，至少保留一个
     db:     { groupId: { 日期: [标的] } }
     favorites: [stockId]          收藏引用，不复制标的，详情和行情共用同一份
     当前分组之外的数据原样保留，切换分组只换「看哪一份」。
     收藏组（g_favorites）是系统组：不能改名、不能删除、不能手动移动进去。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;

    var DEFAULT_GROUP_NAME = '自选';
    var FAVORITES_ID = 'g_favorites';
    var FAVORITES_NAME = '收藏';
    var GROUP_NAME_MAX = 12;
    /* v3 及更早的两个固定组别：迁移时合并进默认分组 */
    var LEGACY_GROUPS = ['优选组', '落选组'];

    var IDB_NAME = 'model-backtest-center';
    var IDB_STORE = 'snapshots';
    var IDB_KEY = 'main';
    /* v5：在 v4 用户分组之上增加「收藏」系统组与 favorites 引用。
       v4 快照首次打开会原样接管并回写 v5；v3 先迁进默认分组。 */
    var VERSION = 5;
    var MIGRATE_FROM_V4 = 4;
    var MIGRATE_FROM = 3;
    var LS_FULL = 'model-backtest-center-backup-v4';
    var LS_DELTA = 'model-backtest-center-delta-v4';
    var LS_FULL_V3 = 'model-backtest-center-backup-v3';
    var LS_DELTA_V3 = 'model-backtest-center-delta-v3';

    var state = {
        groups: [],
        activeGroupId: '',
        db: {},              // { groupId: { date: [stock] } }
        favorites: [],       // [stockId]，收藏组只存引用
        dates: [],           // 当前分组的日期索引（倒序）
        selectedDate: '',
        savedAt: null,
        backend: '尚未保存',
        storage: { persisted: null, usage: null, quota: null },
        legacyCleared: false, // 是否丢弃过旧版演示数据（用于首次提示）
        migrated: false       // 是否刚从旧版迁移过来（需要回写当前快照）
    };

    /** 兼容旧版本 localStorage 增量日志；新版本降级时统一写整库快照。 */
    var pendingRecords = [];

    /* ---------------- 校验 ---------------- */
    function validStock(stock) {
        if (!stock || typeof stock !== 'object' || Array.isArray(stock)) return false;
        if (typeof stock.id !== 'string' || !stock.id.trim()) return false;
        return Array.isArray(stock.track);
    }

    function validGroupList(groups) {
        if (!Array.isArray(groups) || !groups.length) return false;
        var names = new Set();
        return groups.every(function (group) {
            if (!group || typeof group !== 'object' || Array.isArray(group)) return false;
            if (typeof group.id !== 'string' || !group.id.trim()) return false;
            if (typeof group.name !== 'string' || !group.name.trim()) return false;
            if (names.has(group.name)) return false;
            names.add(group.name);
            return true;
        });
    }

    /** 收藏引用只允许非空字符串，重复项在收进 state 时去重 */
    function normalizeFavorites(list) {
        if (!Array.isArray(list)) return [];
        var seen = Object.create(null);
        return list.filter(function (id) {
            if (typeof id !== 'string' || !id.trim() || seen[id]) return false;
            seen[id] = true;
            return true;
        });
    }

    function validGroupDb(groupDb) {
        if (!groupDb || typeof groupDb !== 'object' || Array.isArray(groupDb)) return false;
        return Object.keys(groupDb).every(function (date) {
            var list = groupDb[date];
            if (!util.isValidISODate(date) || !Array.isArray(list)) return false;
            return list.every(validStock);
        });
    }

    function validDatabase(groups, data) {
        if (!validGroupList(groups)) return false;
        if (!data || typeof data !== 'object' || Array.isArray(data)) return false;

        var ids = groups.map(function (group) { return group.id; });
        var seen = new Set();

        return Object.keys(data).every(function (groupId) {
            if (ids.indexOf(groupId) < 0) return false;
            var groupDb = data[groupId];
            if (!validGroupDb(groupDb)) return false;

            return Object.keys(groupDb).every(function (date) {
                return groupDb[date].every(function (stock) {
                    if (seen.has(stock.id)) return false;
                    seen.add(stock.id);
                    return true;
                });
            });
        });
    }

    /** v3 结构：{ 日期: { 优选组: [], 落选组: [] } }
        兼容不完整的历史数据：某个组别缺失 / 为空都不算错，只有格式真坏了才拒绝 */
    function validLegacyDatabase(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
        var seen = new Set();

        return Object.keys(value).every(function (date) {
            var batch = value[date];
            if (!util.isValidISODate(date) || !batch || typeof batch !== 'object' || Array.isArray(batch)) return false;

            return Object.keys(batch).every(function (group) {
                if (LEGACY_GROUPS.indexOf(group) < 0) return true;
                var list = batch[group];
                if (!Array.isArray(list)) return false;
                return list.every(function (stock) {
                    if (!validStock(stock)) return false;
                    if (seen.has(stock.id)) return false;
                    seen.add(stock.id);
                    return true;
                });
            });
        });
    }

    /** v3 → v4：两个固定组别合并进默认分组，同一天内按 id 去重 */
    function migrateLegacy(data) {
        var groupId = 'g_default';
        var db = {};
        db[groupId] = {};

        Object.keys(data).forEach(function (date) {
            var batch = data[date] || {};
            var list = [];
            var seen = Object.create(null);

            LEGACY_GROUPS.forEach(function (group) {
                var stocks = Array.isArray(batch[group]) ? batch[group] : [];
                stocks.forEach(function (stock) {
                    if (!stock || !stock.id || seen[stock.id]) return;
                    seen[stock.id] = true;
                    list.push(stock);
                });
            });

            if (list.length) db[groupId][date] = list;
        });

        return {
            groups: [{ id: groupId, name: DEFAULT_GROUP_NAME }],
            db: db
        };
    }

    /* ---------------- IndexedDB ---------------- */
    function openIndexedDB() {
        return new Promise(function (resolve, reject) {
            if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
            var request;
            var settled = false;
            try {
                request = window.indexedDB.open(IDB_NAME, 1);
            } catch (error) {
                reject(error);
                return;
            }
            request.onupgradeneeded = function () {
                var db = request.result;
                if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
            };
            request.onsuccess = function () {
                var db = request.result;
                db.onversionchange = function () { db.close(); };
                if (settled) { db.close(); return; }
                settled = true;
                resolve(db);
            };
            request.onerror = function () {
                if (settled) return;
                settled = true;
                reject(request.error || new Error('IndexedDB open failed'));
            };
            request.onblocked = function () {
                if (settled) return;
                settled = true;
                reject(new Error('IndexedDB blocked by another open tab'));
            };
        });
    }

    function readSnapshot() {
        return openIndexedDB().then(function (db) {
            return new Promise(function (resolve, reject) {
                var tx;
                var value = null;
                try {
                    tx = db.transaction(IDB_STORE, 'readonly');
                    var req = tx.objectStore(IDB_STORE).get(IDB_KEY);
                    req.onsuccess = function () { value = req.result || null; };
                    req.onerror = function () { /* 由事务错误统一收口 */ };
                    tx.oncomplete = function () { db.close(); resolve(value); };
                    tx.onerror = function () { db.close(); reject(tx.error || new Error('IndexedDB read failed')); };
                    tx.onabort = function () { db.close(); reject(tx.error || new Error('IndexedDB read aborted')); };
                } catch (error) {
                    db.close();
                    reject(error);
                }
            });
        });
    }

    function writeSnapshot(snapshot) {
        return openIndexedDB().then(function (db) {
            return new Promise(function (resolve, reject) {
                var tx;
                try {
                    tx = db.transaction(IDB_STORE, 'readwrite');
                    tx.objectStore(IDB_STORE).put(snapshot, IDB_KEY);
                    tx.oncomplete = function () { db.close(); resolve(); };
                    tx.onerror = function () { db.close(); reject(tx.error || new Error('IndexedDB write failed')); };
                    tx.onabort = function () { db.close(); reject(tx.error || new Error('IndexedDB write aborted')); };
                } catch (error) {
                    db.close();
                    reject(error);
                }
            });
        });
    }

    /* ---------------- 读取 ---------------- */
    /** 把一份快照收进 state。返回 true 表示这份数据可用 */
    function adoptSnapshot(snapshot) {
        if (!snapshot || typeof snapshot !== 'object') return false;

        if (snapshot.version === VERSION || snapshot.version === MIGRATE_FROM_V4) {
            if (!validDatabase(snapshot.groups, snapshot.data)) { state.legacyCleared = true; return false; }
            state.groups = snapshot.groups;
            state.db = snapshot.data;
            state.favorites = snapshot.version === VERSION
                ? normalizeFavorites(snapshot.favorites)
                : [];
            state.activeGroupId = groupById(snapshot.activeGroupId)
                ? snapshot.activeGroupId
                : snapshot.groups[0].id;
            state.savedAt = snapshot.updatedAt || null;
            // v4 没有收藏字段：接管后回写一次 v5，避免每次启动重复迁移
            if (snapshot.version === MIGRATE_FROM_V4) state.migrated = true;
            return true;
        }

        if (snapshot.version === MIGRATE_FROM && validLegacyDatabase(snapshot.data)) {
            var migrated = migrateLegacy(snapshot.data);
            state.groups = migrated.groups;
            state.db = migrated.db;
            state.activeGroupId = migrated.groups[0].id;
            state.savedAt = snapshot.updatedAt || null;
            state.migrated = true;
            return true;
        }

        state.legacyCleared = true;
        return false;
    }

    function loadFromIndexedDB() {
        return readSnapshot().then(function (snapshot) {
            if (!adoptSnapshot(snapshot)) return false;
            state.backend = '本机自动保存';
            return true;
        }).catch(function () { return false; });
    }

    /** 从 localStorage 读取旧版全量备份与增量日志。
     *  即使 IndexedDB 可用也必须检查：旧代码在 IDB 写入失败时会把新记录写进
     *  localStorage，下一次启动若只读 IDB，这些记录就会被静默漏掉。
     */
    function loadFromLocalStorage(indexedDbLoaded) {
        var adoptedLocal = false;

        function readStored(key) {
            try {
                var raw = localStorage.getItem(key);
                return raw ? JSON.parse(raw) : null;
            } catch (error) {
                return null;
            }
        }

        // 分别读取新旧整库备份，单个键损坏不能阻断另一个备份或增量日志恢复。
        var fullCandidates = [LS_FULL, LS_FULL_V3].map(readStored).filter(function (snapshot) {
            if (!snapshot || typeof snapshot !== 'object') return false;
            if (snapshot.version === VERSION || snapshot.version === MIGRATE_FROM_V4) {
                return validDatabase(snapshot.groups, snapshot.data);
            }
            return snapshot.version === MIGRATE_FROM && validLegacyDatabase(snapshot.data);
        });

        fullCandidates.sort(function (a, b) {
            return (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0);
        });

        var localTime = 0;
        var currentTime = Date.parse(state.savedAt || '') || 0;
        if (fullCandidates.length) {
            var localSnapshot = fullCandidates[0];
            localTime = Date.parse(localSnapshot.updatedAt || '') || 0;
            var shouldAdopt = !indexedDbLoaded || localTime > currentTime;
            if (shouldAdopt && adoptSnapshot(localSnapshot)) {
                state.backend = '本机备用存储';
                state.legacyCleared = false;
                adoptedLocal = true;
            } else if (indexedDbLoaded && localTime <= currentTime) {
                // 主库已确认更新时清掉旧副本，避免以后主库被清空后又恢复到旧版本。
                try { localStorage.removeItem(LS_FULL); } catch (error) { /* 忽略 */ }
                try { localStorage.removeItem(LS_FULL_V3); } catch (error) { /* 忽略 */ }
            }
        }

        // 老版本把新增记录单独写入 delta。只合并比当前快照更新的日志，
        // 避免把已删除记录从过期日志中复活。损坏的 delta 不应影响有效整库快照。
        var deltaCandidates = [LS_DELTA, LS_DELTA_V3].map(readStored).filter(function (delta) {
            return delta && Array.isArray(delta.records);
        });
        deltaCandidates.sort(function (a, b) {
            return (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0);
        });

        if (deltaCandidates.length) {
            var delta = deltaCandidates[0];
            var deltaTime = Date.parse(delta.updatedAt || '') || 0;
            var baseTime = Date.parse(state.savedAt || '') || 0;
            if ((!indexedDbLoaded && !state.savedAt) || deltaTime > baseTime) {
                pendingRecords = delta.records.map(function (item) {
                    if (!item || !util.isValidISODate(item.date) || !validStock(item.stock)) return null;
                    /* v3 增量记录里存的是组别名，迁移后统一落在默认分组 */
                    var groupId = item.groupId
                        || (LEGACY_GROUPS.indexOf(item.group) >= 0 ? 'g_default' : '');
                    if (!groupId) return null;
                    return { groupId: groupId, date: item.date, stock: item.stock };
                }).filter(Boolean);
                if (pendingRecords.length) state.backend = '本机备用存储（待合并）';
            } else if (indexedDbLoaded && deltaTime <= baseTime) {
                removeLegacyDeltas();
            }
        }

        if (!indexedDbLoaded && !adoptedLocal && !pendingRecords.length) {
            state.backend = '备用存储暂不可用';
        }
        return adoptedLocal;
    }

    /* ---------------- 写入 ----------------
       所有写入串成一条链：行情同步可能连续更新多只标的，
       如果并发写 IndexedDB，最后一次写不一定是最新快照。 */
    var persistChain = Promise.resolve();
    var persistTimer = null;

    function persist(showFeedback) {
        var job = persistChain.then(function () { return writeAll(showFeedback); });
        persistChain = job.catch(function () { /* 失败已在 writeAll 内提示 */ });
        return job;
    }

    /** 行情同步后的兜底保存：合并短时间内的多次变更，避免频繁写盘 */
    function persistSoon(delayMs) {
        clearTimeout(persistTimer);
        persistTimer = setTimeout(function () {
            persistTimer = null;
            persist(false);
        }, delayMs || 900);
    }

    /** iOS 切后台可能很快冻结页面：把尚未触发的行情合并写入提前提交。 */
    function flushPendingPersist() {
        if (persistTimer === null) return;
        clearTimeout(persistTimer);
        persistTimer = null;
        return persist(false);
    }

    if (typeof document !== 'undefined' && document.addEventListener) {
        document.addEventListener('visibilitychange', function () {
            if (document.hidden) flushPendingPersist();
        });
    }
    if (typeof window !== 'undefined' && window.addEventListener) {
        window.addEventListener('pagehide', flushPendingPersist);
    }

    function removeLegacyDeltas() {
        try { localStorage.removeItem(LS_DELTA); } catch (error) { /* 不影响主存储 */ }
        try { localStorage.removeItem(LS_DELTA_V3); } catch (error) { /* 不影响主存储 */ }
    }

    function writeAll(showFeedback) {
        var snapshot = {
            version: VERSION,
            updatedAt: new Date().toISOString(),
            groups: state.groups,
            activeGroupId: state.activeGroupId,
            data: state.db,
            favorites: state.favorites
        };

        return writeSnapshot(snapshot).then(function () {
            state.backend = '本机自动保存';
            state.savedAt = snapshot.updatedAt;
            pendingRecords = [];
            removeLegacyDeltas();
            // 若此前曾降级写过整库快照，主库重新写入成功后清除旧副本，
            // 避免未来 IDB 被清空时把过期快照当成最新数据恢复，造成静默回滚。
            try { localStorage.removeItem(LS_FULL); } catch (error) { /* 不影响主库 */ }
            try { localStorage.removeItem(LS_FULL_V3); } catch (error) { /* 不影响主库 */ }
            if (showFeedback) util.showToast('已保存到本机');
            return true;
        }).catch(function (idbError) {
            // IDB 不可用时只能降级保存完整快照。旧版 delta 只能表达新增，
            // 无法可靠表示删除、移动、重命名、收藏及整组导入/覆盖等操作。
            try {
                var serialized = JSON.stringify(snapshot);
                // localStorage 容量通常远小于 IndexedDB；按 UTF-16 字符数保守限额，
                // 超限就明确报错，不再提示「已保存」造成用户误判。
                if (serialized.length > 1800000) {
                    throw new Error('当前数据量超出本机备用存储容量，请恢复 IndexedDB 或导出备份');
                }
                localStorage.setItem(LS_FULL, serialized);
                try { localStorage.removeItem(LS_FULL_V3); } catch (error) { /* 不影响新备份 */ }
                removeLegacyDeltas();
                state.backend = '本机备用存储';
                state.savedAt = snapshot.updatedAt;
                pendingRecords = [];
                if (showFeedback) util.showToast('已保存到本机备用空间');
                return true;
            } catch (storageError) {
                state.backend = '保存失败';
                state.saveError = storageError && storageError.message || (idbError && idbError.message) || '存储不可用';
                util.showToast('本次修改未能可靠保存，请立即导出 JSON 备份');
                return false;
            }
        });
    }

    /** 请求浏览器将当前站点标记为 persistent，并读取容量估算。
     *  iOS Safari / 主屏幕网页 App 会按自身启发式决定是否授予；不能将其视为绝对保证。
     */
    function inspectStorage() {
        var manager = window.navigator && window.navigator.storage;
        if (!manager) return Promise.resolve(state.storage);

        var persistedPromise = typeof manager.persisted === 'function'
            ? Promise.resolve().then(function () { return manager.persisted(); })
            : Promise.resolve(null);

        return persistedPromise.then(function (persisted) {
            state.storage.persisted = typeof persisted === 'boolean' ? persisted : null;
            if (state.storage.persisted !== true && typeof manager.persist === 'function') {
                return Promise.resolve().then(function () { return manager.persist(); }).then(function (granted) {
                    state.storage.persisted = !!granted;
                }, function () {
                    state.storage.persisted = false;
                });
            }
        }).then(function () {
            if (typeof manager.estimate !== 'function') return;
            return Promise.resolve().then(function () { return manager.estimate(); }).then(function (estimate) {
                state.storage.usage = Number.isFinite(estimate && estimate.usage) ? estimate.usage : null;
                state.storage.quota = Number.isFinite(estimate && estimate.quota) ? estimate.quota : null;
            });
        }).then(function () {
            return state.storage;
        }).catch(function () {
            return state.storage;
        });
    }

    function formatStorageBytes(bytes) {
        if (!Number.isFinite(bytes) || bytes < 0) return '';
        if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
        return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    function storageSummary() {
        var parts = [];
        if (state.storage.persisted === true) parts.push('系统已授予持久化保护');
        else if (state.storage.persisted === false) parts.push('系统未授予持久化保护，空间紧张时仍可能回收');
        else parts.push('浏览器未提供持久化状态');
        if (state.storage.usage !== null) parts.push('已用 ' + formatStorageBytes(state.storage.usage));
        if (state.storage.quota !== null) parts.push('上限约 ' + formatStorageBytes(state.storage.quota));
        return parts.join(' · ');
    }

    /* ---------------- 索引与选中 ---------------- */
    function refreshDates() {
        var groupDb = activeDb();
        state.dates = Object.keys(groupDb).sort(function (a, b) { return b.localeCompare(a); });
        if (state.dates.indexOf(state.selectedDate) < 0) {
            state.selectedDate = state.dates[0] || util.todayISO();
        }
    }

    function setSelectedDate(date) {
        if (!date) return;
        state.selectedDate = date;
    }

    /* ---------------- 分组 ---------------- */
    function groups() { return state.groups; }

    function groupById(id) {
        for (var i = 0; i < state.groups.length; i++) {
            if (state.groups[i].id === id) return state.groups[i];
        }
        return null;
    }

    function isFavoritesGroup(groupId) {
        return groupId === FAVORITES_ID;
    }

    function isSystemGroup(groupId) {
        return groupId === FAVORITES_ID;
    }

    /** 全库按 id 建索引；收藏只存 id，展示时始终取回原标的 */
    function stockIndex() {
        var index = Object.create(null);
        Object.keys(state.db).forEach(function (groupId) {
            var groupDb = state.db[groupId] || {};
            Object.keys(groupDb).forEach(function (date) {
                var list = groupDb[date];
                if (!Array.isArray(list)) return;
                list.forEach(function (stock) {
                    if (stock && stock.id) index[stock.id] = stock;
                });
            });
        });
        return index;
    }

    function favoriteStocks() {
        if (!state.favorites.length) return [];
        var index = stockIndex();
        return state.favorites.map(function (id) { return index[id]; }).filter(Boolean);
    }

    function isFavorite(stockId) {
        return state.favorites.indexOf(stockId) >= 0;
    }

    /** 收藏 / 取消收藏。返回 true 表示当前已收藏 */
    function toggleFavorite(stockId) {
        if (!stockId || !locateStock(stockId)) return false;
        var index = state.favorites.indexOf(stockId);
        if (index >= 0) {
            state.favorites.splice(index, 1);
            return false;
        }
        state.favorites.push(stockId);
        return true;
    }

    function activeGroup() {
        return groupById(state.activeGroupId) || state.groups[0] || null;
    }

    function activeDb() {
        var group = activeGroup();
        return (group && state.db[group.id]) || {};
    }

    /** 当前分组里的全部标的；收藏组返回引用对应的原标的 */
    function activeStocks() {
        if (isFavoritesGroup(activeGroupId())) return favoriteStocks();
        var groupDb = activeDb();
        var list = [];
        Object.keys(groupDb).forEach(function (date) {
            if (Array.isArray(groupDb[date])) list = list.concat(groupDb[date]);
        });
        return list;
    }

    function activeGroupId() {
        var group = activeGroup();
        return group ? group.id : '';
    }

    /** 按指定分组取全部标的；收藏组返回引用对应的原标的。
        统计页左右滑动切组时用，避免改动全局 activeGroupId。 */
    function groupStocks(groupId) {
        if (isFavoritesGroup(groupId)) return favoriteStocks();
        var groupDb = state.db[groupId] || {};
        var list = [];
        Object.keys(groupDb).forEach(function (date) {
            if (Array.isArray(groupDb[date])) list = list.concat(groupDb[date]);
        });
        return list;
    }

    /** 全库扁平清单：{ stock, groupId, date }。
        收藏组跳过 —— 收藏只是引用，原记录都在各自分组里，全局检索不需要重复项。 */
    function allStocks() {
        var out = [];
        state.groups.forEach(function (group) {
            if (isFavoritesGroup(group.id)) return;
            var groupDb = state.db[group.id] || {};
            Object.keys(groupDb).forEach(function (date) {
                var list = groupDb[date];
                if (!Array.isArray(list)) return;
                list.forEach(function (stock) {
                    out.push({ stock: stock, groupId: group.id, date: date });
                });
            });
        });
        return out;
    }

    /** 组内标的只数（跨全部日期） */
    function countStocks(groupId) {
        if (isFavoritesGroup(groupId)) return favoriteStocks().length;
        var groupDb = state.db[groupId] || {};
        return Object.keys(groupDb).reduce(function (sum, date) {
            var list = groupDb[date];
            return sum + (Array.isArray(list) ? list.length : 0);
        }, 0);
    }

    function cleanGroupName(name) {
        return String(name === null || name === undefined ? '' : name).trim().slice(0, GROUP_NAME_MAX);
    }

    function setActiveGroup(groupId) {
        if (!groupById(groupId) || groupId === activeGroupId()) return false;
        state.activeGroupId = groupId;
        state.selectedDate = '';
        refreshDates();
        return true;
    }

    /** 新建分组。返回新建的分组，名字为空 / 重名时返回 null */
    function addGroup(name) {
        var clean = cleanGroupName(name);
        if (!clean) return null;
        if (state.groups.some(function (group) { return group.name === clean; })) return null;
        if (clean === FAVORITES_NAME) return null;

        var group = {
            id: 'g_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            name: clean
        };
        state.groups.push(group);
        state.db[group.id] = {};
        return group;
    }

    function renameGroup(groupId, name) {
        var group = groupById(groupId);
        var clean = cleanGroupName(name);
        if (!group || !clean || isSystemGroup(groupId)) return false;
        if (state.groups.some(function (item) { return item.id !== groupId && item.name === clean; })) return false;

        group.name = clean;
        return true;
    }

    /** 删除分组（组内记录一并删除）。系统组与最后一个分组都不可删 */
    function removeGroup(groupId) {
        if (isSystemGroup(groupId)) return false;
        if (state.groups.length <= 1) return false;

        var index = -1;
        for (var i = 0; i < state.groups.length; i++) {
            if (state.groups[i].id === groupId) { index = i; break; }
        }
        if (index < 0) return false;

        state.groups.splice(index, 1);
        delete state.db[groupId];
        pendingRecords = pendingRecords.filter(function (item) { return item.groupId !== groupId; });
        // 被删分组里的标的已不存在，收藏引用一起清掉
        state.favorites = state.favorites.filter(function (id) { return !!locateStock(id); });

        if (activeGroupId() === groupId || !groupById(state.activeGroupId)) {
            state.activeGroupId = state.groups[0].id;
            state.selectedDate = '';
            refreshDates();
        }
        return true;
    }

    /**
     * 分组排序：把 sourceId 移到 targetId 所在的位置（iOS 长按拖动的落点）。
     * 系统组「收藏」永远钉在最前，不参与排序，也不允许被拖到它前面。
     * 返回是否真的动了顺序。
     */
    function reorderGroup(sourceId, targetId) {
        if (!sourceId || !targetId || sourceId === targetId) return false;
        if (isSystemGroup(sourceId) || isSystemGroup(targetId)) return false;

        var from = -1;
        var to = -1;
        for (var i = 0; i < state.groups.length; i++) {
            if (state.groups[i].id === sourceId) from = i;
            if (state.groups[i].id === targetId) to = i;
        }
        if (from < 0 || to < 0) return false;

        var moved = state.groups.splice(from, 1)[0];
        state.groups.splice(to, 0, moved);
        return from !== to;
    }

    /** 复制分组：新组名 = 原名 + 【1】（被占用就往后数），组内记录整份深拷贝。
        记录的 id 全部重新生成 —— 详情页、收藏都靠 id 寻址，两份记录不能共用一个地址。 */
    function duplicateGroup(groupId) {
        if (isSystemGroup(groupId)) return null;
        var src = groupById(groupId);
        if (!src) return null;

        /* 组名最多 12 个字：先截短原名，再拼后缀，保证「【1】」完整可见 */
        var name = '';
        for (var i = 1; i <= 99; i++) {
            var suffix = '【' + i + '】';
            var candidate = src.name.slice(0, GROUP_NAME_MAX - suffix.length) + suffix;
            if (!state.groups.some(function (group) { return group.name === candidate; })) {
                name = candidate;
                break;
            }
        }
        if (!name) return null;

        var group = {
            id: 'g_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            name: name
        };
        state.groups.push(group);

        var srcDb = state.db[groupId] || {};
        var copyDb = {};
        Object.keys(srcDb).forEach(function (date) {
            var list = srcDb[date];
            if (!Array.isArray(list)) return;
            copyDb[date] = list.map(function (stock) {
                var clone = JSON.parse(JSON.stringify(stock));
                clone.id = util.makeId();
                /* IndexedDB 不可用时的 localStorage 增量兜底也要能表达这次复制 */
                pendingRecords.push({ groupId: group.id, date: date, stock: clone });
                return clone;
            });
        });
        state.db[group.id] = copyDb;
        return group;
    }

    /* ---------------- 领域操作 ---------------- */
    function ensureBatch(date, groupId) {
        var gid = groupId || activeGroupId();
        if (!state.db[gid]) state.db[gid] = {};
        if (!Array.isArray(state.db[gid][date])) state.db[gid][date] = [];
        return state.db[gid][date];
    }

    /** 当前分组里某一天的标的列表（找不到时返回空数组，绝不返回 null） */
    function stocksOf(date, groupId) {
        var groupDb = state.db[groupId || activeGroupId()];
        var list = groupDb && groupDb[date];
        return Array.isArray(list) ? list : [];
    }

    function findStock(date, stockId, groupId) {
        var list = stocksOf(date, groupId);
        for (var i = 0; i < list.length; i++) {
            if (list[i].id === stockId) return list[i];
        }
        return null;
    }

    /** 判断同一天同一分组里是否已有该标的（按代码优先、其次名称） */
    function hasDuplicate(date, code, name) {
        var list = stocksOf(date);
        /* code 为 '--' 时不能当有效代码用，否则两边都算成「code:--」，同名不同股会互相误判 */
        var validCode = code && code !== '--';
        var key = validCode ? 'code:' + code : 'name:' + String(name || '').toLowerCase();
        return list.some(function (item) {
            var itemKey = item.code && item.code !== '--'
                ? 'code:' + item.code
                : 'name:' + String(item.name || '').toLowerCase();
            return itemKey === key;
        });
    }

    function addStock(date, stock, groupId) {
        var gid = groupId || activeGroupId();
        ensureBatch(date, gid).unshift(stock);
        pendingRecords.push({ groupId: gid, date: date, stock: stock });
        if (gid === activeGroupId()) refreshDates();
        return stock;
    }

    /** 按 id 反查标的所在的分组、日期与下标（详情页只拿得到 id） */
    function locateStock(stockId) {
        var groupIds = Object.keys(state.db);
        for (var g = 0; g < groupIds.length; g++) {
            var groupDb = state.db[groupIds[g]] || {};
            var dates = Object.keys(groupDb);
            for (var d = 0; d < dates.length; d++) {
                var list = groupDb[dates[d]] || [];
                for (var i = 0; i < list.length; i++) {
                    if (list[i].id === stockId) {
                        return { groupId: groupIds[g], date: dates[d], index: i, stock: list[i] };
                    }
                }
            }
        }
        return null;
    }

    /** 删除后如果这一天已经空了，把整天的批次一起清掉，避免留下空壳日期 */
    function dropDateIfEmpty(date, groupId) {
        var groupDb = state.db[groupId];
        if (!groupDb || !groupDb[date]) return;
        if (!groupDb[date].length) delete groupDb[date];
    }

    /** 删除一只标的。返回 true 表示确实删掉了 */
    function removeStock(stockId) {
        var found = locateStock(stockId);
        if (!found) return false;

        state.db[found.groupId][found.date].splice(found.index, 1);
        dropDateIfEmpty(found.date, found.groupId);
        // 收藏只是引用：原记录删除后必须同步摘掉，否则收藏列表会留下空指针
        state.favorites = state.favorites.filter(function (id) { return id !== stockId; });
        // 增量记录里也要摘掉，否则 IndexedDB 写失败走 localStorage 降级时
        // 这条已删除的记录会在下次启动被重新合并回来
        pendingRecords = pendingRecords.filter(function (item) {
            return !item.stock || item.stock.id !== stockId;
        });
        if (found.groupId === activeGroupId()) refreshDates();
        return true;
    }

    /**
     * 删除并返回「撤销快照」：位置、原始标的、是否被收藏。
     * 列表左滑删除给的是即时反馈，误触时必须能一键还原，所以不直接丢掉数据。
     */
    function takeStock(stockId) {
        var found = locateStock(stockId);
        if (!found) return null;

        var snapshot = {
            groupId: found.groupId,
            date: found.date,
            index: found.index,
            stock: found.stock,
            favorite: state.favorites.indexOf(stockId) >= 0
        };
        return removeStock(stockId) ? [snapshot] : null;
    }

    /** 删除一整天（整组）并返回撤销快照数组 */
    function takeBatch(date, groupId) {
        var gid = groupId || activeGroupId();
        var list = stocksOf(date, gid);
        if (!list.length) return null;

        var snapshots = list.map(function (stock, index) {
            return {
                groupId: gid,
                date: date,
                index: index,
                stock: stock,
                favorite: state.favorites.indexOf(stock.id) >= 0
            };
        });

        snapshots.slice().reverse().forEach(function (item) { removeStock(item.stock.id); });
        return snapshots;
    }

    /** 按快照把删掉的记录放回去（同一天内按原下标从小到大插，顺序不会乱） */
    function restoreRemoved(snapshots) {
        if (!Array.isArray(snapshots) || !snapshots.length) return false;

        snapshots.slice().sort(function (a, b) {
            if (a.date !== b.date) return a.date < b.date ? -1 : 1;
            return a.index - b.index;
        }).forEach(function (item) {
            if (!groupById(item.groupId) || !item.stock || !item.stock.id) return;
            if (locateStock(item.stock.id)) return;      // 已经存在就不重复插

            var batch = ensureBatch(item.date, item.groupId);
            batch.splice(Math.min(item.index, batch.length), 0, item.stock);
            if (item.favorite && state.favorites.indexOf(item.stock.id) < 0) {
                state.favorites.push(item.stock.id);
            }
            pendingRecords.push({ groupId: item.groupId, date: item.date, stock: item.stock });
        });

        refreshDates();
        return true;
    }

    /**
     * 改推荐日：把标的从旧批次整体挪到新日期批次。
     * track 必须清空 —— 日期一换，原来那串行情就不再对应新的 D0，
     * 留着会被当成「新日期下的收益」展示，那是错的。
     * 返回 null 表示失败或目标日期已有同一只标的。
     */
    function moveStockToDate(stockId, toDate) {
        var found = locateStock(stockId);
        if (!found || !util.isValidISODate(toDate)) return null;
        if (found.date === toDate) return { stock: found.stock, groupId: found.groupId, moved: false };

        var list = state.db[found.groupId][toDate] || [];
        var duplicated = list.some(function (item) {
            if (item.code && item.code !== '--') return item.code === found.stock.code;
            return String(item.name || '').toLowerCase() === String(found.stock.name || '').toLowerCase();
        });
        if (duplicated) return null;

        state.db[found.groupId][found.date].splice(found.index, 1);
        dropDateIfEmpty(found.date, found.groupId);

        var stock = found.stock;
        stock.recDate = toDate;
        stock.track = [];
        stock.baseDate = '';
        stock.syncedAt = 0;
        stock.syncState = 'idle';
        stock.syncError = '';

        ensureBatch(toDate, found.groupId).unshift(stock);
        retargetPending(stock.id, found.groupId, toDate);
        refreshDates();
        return { stock: stock, groupId: found.groupId, moved: true };
    }

    /**
     * 换分组：日期与行情都保留（基准价和序列仍然有效），只是归属换到另一个分组。
     * 返回 null 表示目标分组里已经有同一只标的。
     */
    function moveStockToGroup(stockId, toGroupId) {
        var found = locateStock(stockId);
        if (!found || !groupById(toGroupId) || isFavoritesGroup(toGroupId)) return null;
        if (found.groupId === toGroupId) return { stock: found.stock, groupId: found.groupId, moved: false };

        var targetList = state.db[toGroupId] && state.db[toGroupId][found.date] || [];
        var stock = found.stock;
        var duplicated = targetList.some(function (item) {
            if (item.code && item.code !== '--') return item.code === stock.code;
            return String(item.name || '').toLowerCase() === String(stock.name || '').toLowerCase();
        });
        if (duplicated) return null;

        state.db[found.groupId][found.date].splice(found.index, 1);
        dropDateIfEmpty(found.date, found.groupId);
        ensureBatch(found.date, toGroupId).unshift(stock);
        retargetPending(stockId, toGroupId, found.date);
        refreshDates();
        return { stock: stock, groupId: toGroupId, moved: true };
    }

    /** 增量记录里同步改指向，否则降级到 localStorage 时会被搬回旧位置 */
    function retargetPending(stockId, groupId, date) {
        pendingRecords.forEach(function (item) {
            if (!item.stock || item.stock.id !== stockId) return;
            item.groupId = groupId;
            item.date = date;
        });
    }

    /* ---------------- 备份 / 换设备迁移 ----------------
       导出的就是这一整份：分组 + 全部记录（含逐日行情）+ 收藏引用 + 当前分组。
       导入分两步走：inspectBackup() 只校验并报出规模，一个字都不动 state；
       importBackup() 才真正落库 —— 选错文件不该有任何副作用。 */
    var BACKUP_APP = 'BackTrack';

    function groupRecordCount(groupDb) {
        return Object.keys(groupDb || {}).reduce(function (sum, date) {
            var list = groupDb[date];
            return sum + (Array.isArray(list) ? list.length : 0);
        }, 0);
    }

    /** 本地全部记录条数（收藏是引用，不重复算） */
    function totalRecords() {
        return Object.keys(state.db).reduce(function (sum, groupId) {
            return sum + groupRecordCount(state.db[groupId]);
        }, 0);
    }

    function backupOf() {
        return {
            app: BACKUP_APP,
            kind: 'backup',
            version: VERSION,
            exportedAt: new Date().toISOString(),
            groups: state.groups.map(function (group) {
                return { id: group.id, name: group.name, system: !!group.system };
            }),
            activeGroupId: state.activeGroupId,
            data: state.db,
            favorites: state.favorites.slice()
        };
    }

    /** 校验一份备份并报出规模。不通过时 reason 用于给出人话提示 */
    function inspectBackup(payload) {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            return { ok: false, reason: 'empty' };
        }
        if (payload.app && payload.app !== BACKUP_APP) return { ok: false, reason: 'foreign' };
        if (!validGroupList(payload.groups) || !validDatabase(payload.groups, payload.data)) {
            return { ok: false, reason: 'broken' };
        }

        var index = Object.create(null);
        Object.keys(payload.data).forEach(function (groupId) {
            var groupDb = payload.data[groupId] || {};
            Object.keys(groupDb).forEach(function (date) {
                (groupDb[date] || []).forEach(function (stock) { index[stock.id] = true; });
            });
        });

        var groups = 0;
        var records = 0;
        payload.groups.forEach(function (group) {
            if (isFavoritesGroup(group.id)) return;
            groups++;
            records += groupRecordCount(payload.data[group.id]);
        });

        var favorites = normalizeFavorites(payload.favorites).filter(function (id) {
            return !!index[id];
        });

        return {
            ok: true,
            groups: groups,
            records: records,
            favorites: favorites.length,
            exportedAt: payload.exportedAt || '',
            version: payload.version || 0
        };
    }

    function stockKeyOf(stock) {
        if (stock && stock.code && stock.code !== '--') return 'c:' + stock.code;
        return 'n:' + String((stock && stock.name) || '').toLowerCase();
    }

    function uniqueGroupName(base) {
        var name = cleanGroupName(base) || '导入分组';

        function used(value) {
            if (value === FAVORITES_NAME) return true;
            return state.groups.some(function (group) { return group.name === value; });
        }

        if (!used(name)) return name;
        var head = name.slice(0, GROUP_NAME_MAX - 3);
        for (var i = 2; i < 100; i++) {
            if (!used(head + ' ' + i)) return head + ' ' + i;
        }
        return head + Date.now().toString(36).slice(-3);
    }

    function uniqueGroupId(preferred) {
        if (preferred && preferred !== FAVORITES_ID && !groupById(preferred) && !state.db[preferred]) {
            return preferred;
        }
        return 'g_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    }

    /**
     * @param {Object} payload 备份 JSON
     * @param {String} mode    'replace' 整份替换（换设备就是它）/ 'merge' 只补本地没有的
     */
    function importBackup(payload, mode) {
        var info = inspectBackup(payload);
        if (!info.ok) return info;

        var replace = mode === 'replace';

        if (replace) {
            state.groups = [];
            state.db = {};
            state.favorites = [];
        }

        var idMap = Object.create(null);
        var createdGroups = 0;

        payload.groups.forEach(function (group) {
            if (isFavoritesGroup(group.id)) {
                idMap[group.id] = FAVORITES_ID;
                /* 覆盖时必须把收藏组按原顺序放回去，否则 ensureFavoritesGroup
                   会把它补到末尾，分组顺序和导出前对不上 */
                if (replace && !groupById(FAVORITES_ID)) {
                    state.groups.push({ id: FAVORITES_ID, name: FAVORITES_NAME, system: true });
                    state.db[FAVORITES_ID] = {};
                }
                return;
            }

            /* 先认 id 再认同名：同一份备份反复导入，不会长出「自选 2」 */
            var local = groupById(group.id);
            if (!local) {
                var wanted = cleanGroupName(group.name);
                local = state.groups.filter(function (item) {
                    return item.id !== FAVORITES_ID && item.name === wanted;
                })[0] || null;
            }
            if (!local) {
                local = { id: uniqueGroupId(group.id), name: uniqueGroupName(group.name) };
                state.groups.push(local);
                createdGroups++;
            }
            if (!state.db[local.id]) state.db[local.id] = {};
            idMap[group.id] = local.id;
        });

        var existingIds = stockIndex();
        var existingKeys = Object.create(null);

        Object.keys(state.db).forEach(function (groupId) {
            var groupDb = state.db[groupId] || {};
            Object.keys(groupDb).forEach(function (date) {
                (groupDb[date] || []).forEach(function (stock) {
                    existingKeys[groupId + '|' + date + '|' + stockKeyOf(stock)] = true;
                });
            });
        });

        var added = 0;
        var skipped = 0;

        Object.keys(payload.data).forEach(function (incomingGid) {
            var localGid = idMap[incomingGid];
            if (!localGid) return;

            var groupDb = payload.data[incomingGid] || {};
            Object.keys(groupDb).forEach(function (date) {
                var list = groupDb[date];
                if (!Array.isArray(list) || !list.length) return;

                var target = ensureBatch(date, localGid);
                list.forEach(function (stock) {
                    /* 同一天同分组里代码（或名称）相同就算同一条：同一份备份
                       导第二遍不会翻倍，两份不同的备份也能叠在一起 */
                    var key = localGid + '|' + date + '|' + stockKeyOf(stock);
                    if (existingIds[stock.id] || existingKeys[key]) { skipped++; return; }
                    target.push(stock);        // 追加：保留备份里的列表顺序
                    existingKeys[key] = true;
                    added++;
                });
            });
        });

        var finalIndex = stockIndex();
        normalizeFavorites(payload.favorites).forEach(function (id) {
            if (finalIndex[id] && state.favorites.indexOf(id) < 0) state.favorites.push(id);
        });

        var wantActive = idMap[payload.activeGroupId] || '';
        ensureGroups();

        if (replace || !groupById(state.activeGroupId)) {
            state.activeGroupId = groupById(wantActive) ? wantActive : state.groups[0].id;
        }

        state.selectedDate = '';
        refreshDates();

        /* 导入是整库级别的变动，增量记录表达不了「替换」。
           万一 IndexedDB 写不进去，让它走整份 localStorage 备份这条分支。 */

        return {
            ok: true,
            groups: createdGroups,
            records: added,
            skipped: skipped,
            favorites: state.favorites.length
        };
    }

    /* ---------------- 初始化 ---------------- */
    /** 旧数据里可能已经有用户自建的「收藏」分组，先给它让出一个不冲突的名字 */
    function freeGroupName(base) {
        var used = Object.create(null);
        state.groups.forEach(function (group) { used[group.name] = true; });
        if (!used[base]) return base;
        for (var i = 2; i < 100; i++) {
            var name = (base + ' ' + i).slice(0, GROUP_NAME_MAX);
            if (!used[name]) return name;
        }
        return base;
    }

    function ensureFavoritesGroup() {
        var group = groupById(FAVORITES_ID);
        if (group) {
            group.name = FAVORITES_NAME;
            group.system = true;
        } else {
            state.groups.forEach(function (item) {
                if (item.id !== FAVORITES_ID && item.name === FAVORITES_NAME) {
                    item.name = freeGroupName('收藏 2');
                }
            });
            var at = 0;
            for (var i = 0; i < state.groups.length; i++) {
                if (state.groups[i].id === 'g_default') { at = i + 1; break; }
            }
            state.groups.splice(at, 0, { id: FAVORITES_ID, name: FAVORITES_NAME, system: true });
        }
        if (!state.db[FAVORITES_ID]) state.db[FAVORITES_ID] = {};
    }

    function ensureGroups() {
        if (!state.groups.length) {
            state.groups = [{ id: 'g_default', name: DEFAULT_GROUP_NAME }];
        }
        state.groups.forEach(function (group) {
            if (!state.db[group.id]) state.db[group.id] = {};
        });
        ensureFavoritesGroup();

        // 指向已删除标的的收藏引用直接清掉，避免列表出现空卡片
        var index = stockIndex();
        state.favorites = state.favorites.filter(function (id) { return !!index[id]; });

        if (!groupById(state.activeGroupId)) state.activeGroupId = state.groups[0].id;
    }

    /**
     * 历史数据里可能存着长于追踪窗口的 track（早期版本没有截止）。
     * 启动时统一裁到 D0…D15，并回写一次，避免旧的长序列继续被读到。
     * @returns {Boolean} 是否真的裁过（裁过才需要回写）
     */
    function clampTracks() {
        var limit = (BT.quote && BT.quote.TRACK_DAYS ? BT.quote.TRACK_DAYS : 15) + 1;
        var changed = false;

        Object.keys(state.db).forEach(function (groupId) {
            var groupDb = state.db[groupId] || {};
            Object.keys(groupDb).forEach(function (date) {
                (groupDb[date] || []).forEach(function (stock) {
                    if (Array.isArray(stock.track) && stock.track.length > limit) {
                        stock.track = stock.track.slice(0, limit);
                        changed = true;
                    }
                });
            });
        });

        return changed;
    }

    function init() {
        return loadFromIndexedDB().then(function (indexedDbLoaded) {
            // 无论 IDB 是否成功读取，都检查本地备份：恢复较新的整库快照，并兼容旧版 delta。
            var adoptedLocal = loadFromLocalStorage(indexedDbLoaded);
            ensureGroups();

            var mergedDelta = false;
            pendingRecords.forEach(function (item) {
                if (!groupById(item.groupId)) return;
                ensureBatch(item.date, item.groupId);
                var list = state.db[item.groupId][item.date];
                var exists = list.some(function (stock) { return stock.id === item.stock.id; });
                if (!exists) {
                    list.unshift(item.stock);
                    mergedDelta = true;
                }
            });

            var needsWrite = !indexedDbLoaded || adoptedLocal || mergedDelta || state.legacyCleared || state.migrated;
            if (clampTracks()) needsWrite = true;
            if (needsWrite) {
                return persist(false).then(function () {
                    pendingRecords = [];
                    return inspectStorage();
                });
            }
            return inspectStorage();
        }).then(function () {
            refreshDates();
            state.selectedDate = state.dates[0] || util.todayISO();
            return state;
        });
    }

    BT.store = {
        GROUP_NAME_MAX: GROUP_NAME_MAX,
        FAVORITES_ID: FAVORITES_ID,
        FAVORITES_NAME: FAVORITES_NAME,
        state: state,
        init: init,
        refreshDates: refreshDates,
        setSelectedDate: setSelectedDate,
        persist: persist,
        persistSoon: persistSoon,
        storageSummary: storageSummary,
        /* 分组 */
        groups: groups,
        groupById: groupById,
        activeGroup: activeGroup,
        activeGroupId: activeGroupId,
        activeDb: activeDb,
        activeStocks: activeStocks,
        groupStocks: groupStocks,
        allStocks: allStocks,
        setActiveGroup: setActiveGroup,
        isFavoritesGroup: isFavoritesGroup,
        isSystemGroup: isSystemGroup,
        addGroup: addGroup,
        duplicateGroup: duplicateGroup,
        renameGroup: renameGroup,
        removeGroup: removeGroup,
        reorderGroup: reorderGroup,
        countStocks: countStocks,
        /* 记录 */
        ensureBatch: ensureBatch,
        stocksOf: stocksOf,
        findStock: findStock,
        hasDuplicate: hasDuplicate,
        addStock: addStock,
        locateStock: locateStock,
        removeStock: removeStock,
        takeStock: takeStock,
        takeBatch: takeBatch,
        restoreRemoved: restoreRemoved,
        moveStockToDate: moveStockToDate,
        moveStockToGroup: moveStockToGroup,
        /* 备份 / 换设备迁移 */
        totalRecords: totalRecords,
        backupOf: backupOf,
        inspectBackup: inspectBackup,
        importBackup: importBackup,
        /* 收藏：只存 stockId，展示时回读原标的 */
        favoriteStocks: favoriteStocks,
        isFavorite: isFavorite,
        toggleFavorite: toggleFavorite
    };
})(window.BT);
