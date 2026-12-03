/* ============================================================
   data/store.js — 数据仓库 + 本机持久化
   ------------------------------------------------------------
   存储策略（保持与旧版本 key 一致，升级不丢数据）：
     1) 首选 IndexedDB（容量大、异步）
     2) 受限环境（file:// / 隐私模式）退回 localStorage
     3) 都失败时明确提示本机存储不可用

   分组模型（v4）：
     groups: [{ id, name }]        用户自建分组，至少保留一个
     db:     { groupId: { 日期: [标的] } }
     当前分组之外的数据原样保留，切换分组只换「看哪一份」。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;

    var DEFAULT_GROUP_NAME = '自选';
    var GROUP_NAME_MAX = 12;
    /* v3 及更早的两个固定组别：迁移时合并进默认分组 */
    var LEGACY_GROUPS = ['优选组', '落选组'];

    var IDB_NAME = 'model-backtest-center';
    var IDB_STORE = 'snapshots';
    var IDB_KEY = 'main';
    /* v4：去掉写死的「优选组 / 落选组」，改为用户自建分组。
       v3 快照会自动迁移进默认分组（数据不丢）；v2 及更早视为演示数据丢弃。 */
    var VERSION = 4;
    var MIGRATE_FROM = 3;
    var LS_FULL = 'model-backtest-center-backup-v4';
    var LS_DELTA = 'model-backtest-center-delta-v4';
    var LS_FULL_V3 = 'model-backtest-center-backup-v3';
    var LS_DELTA_V3 = 'model-backtest-center-delta-v3';

    var state = {
        groups: [],
        activeGroupId: '',
        db: {},              // { groupId: { date: [stock] } }
        dates: [],           // 当前分组的日期索引（倒序）
        selectedDate: '',
        savedAt: null,
        backend: '尚未保存',
        legacyCleared: false, // 是否丢弃过旧版演示数据（用于首次提示）
        migrated: false       // 是否刚从 v3 迁移过来（需要回写一次 v4 快照）
    };

    /** localStorage 里尚未合并进主库的增量记录 */
    var pendingRecords = [];
    var backupPending = false;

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
            if (!('indexedDB' in window)) return reject(new Error('IndexedDB unavailable'));
            var request = indexedDB.open(IDB_NAME, 1);
            request.onupgradeneeded = function () {
                var db = request.result;
                if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
            };
            request.onsuccess = function () { resolve(request.result); };
            request.onerror = function () { reject(request.error || new Error('IndexedDB open failed')); };
            request.onblocked = function () { reject(new Error('IndexedDB blocked')); };
        });
    }

    function readSnapshot() {
        return openIndexedDB().then(function (db) {
            return new Promise(function (resolve, reject) {
                var tx = db.transaction(IDB_STORE, 'readonly');
                var req = tx.objectStore(IDB_STORE).get(IDB_KEY);
                req.onsuccess = function () { var v = req.result; db.close(); resolve(v || null); };
                req.onerror = function () { db.close(); reject(req.error); };
            });
        });
    }

    function writeSnapshot(snapshot) {
        return openIndexedDB().then(function (db) {
            return new Promise(function (resolve, reject) {
                var tx = db.transaction(IDB_STORE, 'readwrite');
                tx.objectStore(IDB_STORE).put(snapshot, IDB_KEY);
                tx.oncomplete = function () { db.close(); resolve(); };
                tx.onerror = function () { db.close(); reject(tx.error || new Error('IndexedDB write failed')); };
                tx.onabort = function () { db.close(); reject(tx.error || new Error('IndexedDB write aborted')); };
            });
        });
    }

    /* ---------------- 读取 ---------------- */
    /** 把一份快照收进 state。返回 true 表示这份数据可用 */
    function adoptSnapshot(snapshot) {
        if (!snapshot || typeof snapshot !== 'object') return false;

        if (snapshot.version === VERSION) {
            if (!validDatabase(snapshot.groups, snapshot.data)) { state.legacyCleared = true; return false; }
            state.groups = snapshot.groups;
            state.db = snapshot.data;
            state.activeGroupId = groupById(snapshot.activeGroupId)
                ? snapshot.activeGroupId
                : snapshot.groups[0].id;
            state.savedAt = snapshot.updatedAt || null;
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

    function loadFromLocalStorage() {
        try {
            var fullRaw = localStorage.getItem(LS_FULL) || localStorage.getItem(LS_FULL_V3);
            if (fullRaw) {
                if (adoptSnapshot(JSON.parse(fullRaw))) state.backend = '本机备用存储';
            }

            var deltaRaw = localStorage.getItem(LS_DELTA) || localStorage.getItem(LS_DELTA_V3);
            if (deltaRaw) {
                var delta = JSON.parse(deltaRaw);
                if (delta && Array.isArray(delta.records)) {
                    pendingRecords = delta.records.map(function (item) {
                        if (!item || !util.isValidISODate(item.date) || !validStock(item.stock)) return null;
                        /* v3 增量记录里存的是组别名，迁移后统一落在默认分组 */
                        var groupId = item.groupId
                            || (LEGACY_GROUPS.indexOf(item.group) >= 0 ? 'g_default' : '');
                        if (!groupId) return null;
                        return { groupId: groupId, date: item.date, stock: item.stock };
                    }).filter(Boolean);

                    state.savedAt = delta.updatedAt || state.savedAt;
                    if (pendingRecords.length) state.backend = '本机备用存储（新增记录）';
                }
            }
        } catch (error) {
            state.backend = '暂不可用';
        }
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
            persist(false);
        }, delayMs || 900);
    }

    function writeAll(showFeedback) {
        var snapshot = {
            version: VERSION,
            updatedAt: new Date().toISOString(),
            groups: state.groups,
            activeGroupId: state.activeGroupId,
            data: state.db
        };

        return writeSnapshot(snapshot).then(function () {
            state.backend = '本机自动保存';
            state.savedAt = snapshot.updatedAt;
            pendingRecords = [];
            backupPending = false;
            if (showFeedback) util.showToast('已保存到本机');
            return true;
        }).catch(function () {
            // IndexedDB 不可用：退回 localStorage
            try {
                if (backupPending) {
                    var serialized = JSON.stringify(snapshot);
                    if (serialized.length > 4 * 1000 * 1000) throw new Error('备份数据超过浏览器备用存储容量');
                    localStorage.setItem(LS_FULL, serialized);
                    localStorage.removeItem(LS_DELTA);
                    state.backend = '本机备用存储';
                    backupPending = false;
                } else {
                    var delta = { version: VERSION, updatedAt: snapshot.updatedAt, records: pendingRecords };
                    localStorage.setItem(LS_DELTA, JSON.stringify(delta));
                    state.backend = '本机备用存储（新增记录）';
                }
                state.savedAt = snapshot.updatedAt;
                if (showFeedback) util.showToast('已保存到本机备用空间');
                return true;
            } catch (error) {
                state.backend = '保存失败';
                util.showToast('本机存储空间不足，本次修改未能保存');
                return false;
            }
        });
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

    function activeGroup() {
        return groupById(state.activeGroupId) || state.groups[0] || null;
    }

    function activeDb() {
        var group = activeGroup();
        return (group && state.db[group.id]) || {};
    }

    function activeGroupId() {
        var group = activeGroup();
        return group ? group.id : '';
    }

    /** 组内标的只数（跨全部日期） */
    function countStocks(groupId) {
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
        if (!group || !clean) return false;
        if (state.groups.some(function (item) { return item.id !== groupId && item.name === clean; })) return false;

        group.name = clean;
        return true;
    }

    /** 删除分组（组内记录一并删除）。至少要留一个分组 */
    function removeGroup(groupId) {
        if (state.groups.length <= 1) return false;

        var index = -1;
        for (var i = 0; i < state.groups.length; i++) {
            if (state.groups[i].id === groupId) { index = i; break; }
        }
        if (index < 0) return false;

        state.groups.splice(index, 1);
        delete state.db[groupId];
        pendingRecords = pendingRecords.filter(function (item) { return item.groupId !== groupId; });

        if (activeGroupId() === groupId || !groupById(state.activeGroupId)) {
            state.activeGroupId = state.groups[0].id;
            state.selectedDate = '';
            refreshDates();
        }
        return true;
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
        // 增量记录里也要摘掉，否则 IndexedDB 写失败走 localStorage 降级时
        // 这条已删除的记录会在下次启动被重新合并回来
        pendingRecords = pendingRecords.filter(function (item) {
            return !item.stock || item.stock.id !== stockId;
        });
        if (found.groupId === activeGroupId()) refreshDates();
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
        if (!found || !groupById(toGroupId)) return null;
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

    /* ---------------- 初始化 ---------------- */
    function ensureGroups() {
        if (!state.groups.length) {
            state.groups = [{ id: 'g_default', name: DEFAULT_GROUP_NAME }];
        }
        state.groups.forEach(function (group) {
            if (!state.db[group.id]) state.db[group.id] = {};
        });
        if (!groupById(state.activeGroupId)) state.activeGroupId = state.groups[0].id;
    }

    function init() {
        return loadFromIndexedDB().then(function (loaded) {
            if (!loaded) loadFromLocalStorage();

            ensureGroups();

            // 从 v3 起不再内置任何演示数据：空库就是空库，绝不伪造收益
            if (state.legacyCleared || state.migrated) {
                // 用迁移后的空库 / v4 快照覆盖旧格式，避免每次启动都重复迁移
                writeAll(false);
            }

            // 合并 localStorage 里的增量记录
            pendingRecords.forEach(function (item) {
                if (!groupById(item.groupId)) return;
                ensureBatch(item.date, item.groupId);
                var list = state.db[item.groupId][item.date];
                var exists = list.some(function (s) { return s.id === item.stock.id; });
                if (!exists) list.unshift(item.stock);
            });

            refreshDates();
            state.selectedDate = state.dates[0] || util.todayISO();
            return state;
        });
    }

    BT.store = {
        GROUP_NAME_MAX: GROUP_NAME_MAX,
        state: state,
        init: init,
        refreshDates: refreshDates,
        setSelectedDate: setSelectedDate,
        persist: persist,
        persistSoon: persistSoon,
        /* 分组 */
        groups: groups,
        groupById: groupById,
        activeGroup: activeGroup,
        activeGroupId: activeGroupId,
        activeDb: activeDb,
        setActiveGroup: setActiveGroup,
        addGroup: addGroup,
        renameGroup: renameGroup,
        removeGroup: removeGroup,
        countStocks: countStocks,
        /* 记录 */
        ensureBatch: ensureBatch,
        stocksOf: stocksOf,
        findStock: findStock,
        hasDuplicate: hasDuplicate,
        addStock: addStock,
        locateStock: locateStock,
        removeStock: removeStock,
        moveStockToDate: moveStockToDate,
        moveStockToGroup: moveStockToGroup
    };
})(window.BT);
