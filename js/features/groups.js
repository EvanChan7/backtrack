/* ============================================================
   features/groups.js — 分组切换与分组设置（底部 Dock 向上弹层）
   ------------------------------------------------------------
   两个页面共用同一个弹层：
     · 列表页  —— 切分组，底部「新建分组 / 设置」；
     · 设置页  —— 复制 / 改名 / 删除 / 导出 / 导入，
                  长按分组行可上下拖动排序（iOS 交互）。
   状态改动全部交给 store，这里只管 DOM 与交互。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;
    var store = BT.store;
    var quote = BT.quote;

    var root = null;
    var btn = null;
    var nameEl = null;
    var menu = null;
    var settingsPage = null; // 独立全屏设置页
    var spBody = null;

    var open = false;        // 分组弹层（选择 / 新建）
    var settingsOpen = false;// 设置页（独立页面）
    var bound = false;       // 事件只绑一次
    var edit = null;         // 行内编辑中：{ kind: 'rename' | 'create', id }
    var confirmId = '';      // 删除确认中的分组 id
    var importState = null;  // 待确认的导入：{ fileName, info, payload }
    var focusInput = false;  // 刚进入编辑态：重建后把焦点放进输入框
    var lastClose = 0;       // 刚关闭的时间戳：防止关面板那一下又被触发按钮打开

    /* 拖动排序状态 */
    var drag = null;
    var LONG_PRESS_MS = 350;
    var DRAG_THRESHOLD = 5;

    function groups() { return store.groups(); }
    function isComposing(event) {
        return event.isComposing || event.keyCode === 229;
    }

    /* ---------------- 面板 HTML ---------------- */
    /** 列表页的一行：勾选 + 名称 + 只数，没有管理图标 */
    function pickRowHtml(group) {
        var esc = util.escapeHTML;
        if (edit && edit.kind === 'rename' && edit.id === group.id) {
            return '<div class="grp-row" data-gid="' + esc(group.id) + '">'
                + '<input class="grp-input" type="text" maxlength="' + store.GROUP_NAME_MAX + '"'
                + ' value="' + esc(group.name) + '" aria-label="分组名称">'
                + '</div>';
        }
        var count = store.countStocks(group.id);
        var active = group.id === store.activeGroupId();
        var system = store.isSystemGroup(group.id);

        return '<div class="grp-row' + (active ? ' active' : '') + (system ? ' is-system' : '') + '"'
            + ' data-gid="' + esc(group.id) + '">'
            + '<button class="grp-pick" type="button" role="radio" aria-checked="' + (active ? 'true' : 'false') + '">'
            + '<span class="grp-check" aria-hidden="true"><svg class="icon"><use href="#i-check"></use></svg></span>'
            + '<span class="grp-name">' + esc(group.name) + '</span>'
            + '<span class="grp-n">' + count + '</span>'
            + '</button>'
            + '</div>';
    }

    /** 设置页的一行：拖动把手 + 名称 + 只数 + 复制/改名/删除 */
    function settingsRowHtml(group) {
        var esc = util.escapeHTML;
        if (edit && edit.kind === 'rename' && edit.id === group.id) {
            return '<div class="grp-row grp-row--settings" data-gid="' + esc(group.id) + '">'
                + '<span class="grp-drag is-ph" aria-hidden="true"></span>'
                + '<input class="grp-input" type="text" maxlength="' + store.GROUP_NAME_MAX + '"'
                + ' value="' + esc(group.name) + '" aria-label="分组名称">'
                + '</div>';
        }

        var count = store.countStocks(group.id);
        var active = group.id === store.activeGroupId();
        var system = store.isSystemGroup(group.id);

        /* 系统组（收藏）不可改动：三个图标位空着，把手也不给；
           普通分组只剩一个时不给删除按钮（分组至少要留一个）。
           把手始终占位，保证每行的名字与数字落在同一条竖线上。 */
        var handle = system
            ? '<span class="grp-drag is-ph" aria-hidden="true"></span>'
            : '<span class="grp-drag" data-act="drag" aria-hidden="true"'
                + ' title="按住上下拖动排序"><svg class="icon"><use href="#i-lines"></use></svg></span>';

        var canDel = !system && groups().length > 1;
        var del = canDel
            ? '<button class="grp-ico" type="button" data-act="remove"'
                + ' aria-label="删除「' + esc(group.name) + '」" title="删除分组（组内记录一并删除）">'
                + '<svg class="icon" aria-hidden="true"><use href="#i-close"></use></svg></button>'
            : '<span class="grp-ico is-ph" aria-hidden="true"></span>';
        var rename = system
            ? '<span class="grp-ico is-ph" aria-hidden="true"></span>'
            : '<button class="grp-ico" type="button" data-act="rename"'
                + ' aria-label="重命名「' + esc(group.name) + '」" title="重命名">'
                + '<svg class="icon" aria-hidden="true"><use href="#i-pencil"></use></svg></button>';
        var copy = system
            ? '<span class="grp-ico is-ph" aria-hidden="true"></span>'
            : '<button class="grp-ico" type="button" data-act="copy"'
                + ' aria-label="复制「' + esc(group.name) + '」" title="复制分组（组内记录一并复制）">'
                + '<svg class="icon" aria-hidden="true"><use href="#i-copy"></use></svg></button>';

        return '<div class="grp-row grp-row--settings' + (active ? ' active' : '') + (system ? ' is-system' : '') + '"'
            + ' data-gid="' + esc(group.id) + '"'
            + (system ? ' title="收藏分组，不可修改"' : '') + '>'
            + handle
            + '<span class="grp-set-name">' + esc(group.name) + '</span>'
            + '<span class="grp-n">' + count + '</span>'
            + copy + rename + del
            + '</div>';
    }

    function confirmHtml(group) {
        var count = store.countStocks(group.id);
        var sub = count
            ? '组内 ' + count + ' 只记录会一并删除，其他分组不受影响'
            : '删除后不可恢复';

        return '<div class="grp-confirm" data-gid="' + util.escapeHTML(group.id) + '">'
            + '<p class="grp-ctitle">删除「' + util.escapeHTML(group.name) + '」？</p>'
            + '<p class="grp-csub">' + sub + '</p>'
            + '<div class="grp-cbtns">'
            + '<button class="grp-mini" type="button" data-act="del-cancel">取消</button>'
            + '<button class="grp-mini danger" type="button" data-act="del-ok">删除</button>'
            + '</div>'
            + '</div>';
    }

    /** 导入确认：就地展开，不另开浮层 */
    function importHtml() {
        var esc = util.escapeHTML;
        var info = importState.info;
        var name = importState.fileName;
        if (name.length > 22) name = name.slice(0, 21) + '…';

        var line = info.groups + ' 个分组 · ' + info.records + ' 条记录'
            + (info.favorites ? ' · 收藏 ' + info.favorites + ' 只' : '');

        return '<div class="grp-confirm grp-confirm--import">'
            + '<p class="grp-ctitle">' + esc(line) + '</p>'
            + '<p class="grp-csub">' + esc(name) + ' · 本地已有 ' + store.totalRecords() + ' 条'
            + '<br>合并只补新的，覆盖整份替换</p>'
            + '<div class="grp-cbtns">'
            + '<button class="grp-mini" type="button" data-act="import-cancel">取消</button>'
            + '<button class="grp-mini is-go" type="button" data-act="import-merge">合并</button>'
            + '<button class="grp-mini is-danger" type="button" data-act="import-replace">覆盖</button>'
            + '</div>'
            + '</div>';
    }

    /* ---------------- 列表页：底部两个入口 ---------------- */
    function listFootHtml() {
        if (edit && edit.kind === 'create') {
            return '<div class="grp-row grp-row--edit">'
                + '<input class="grp-input" type="text" maxlength="' + store.GROUP_NAME_MAX + '"'
                + ' placeholder="新分组名称" aria-label="新分组名称">'
                + '</div>';
        }
        return '<div class="grp-foot">'
            + '<button class="grp-foot-btn is-primary" type="button" data-act="new">'
            + '<svg class="icon" aria-hidden="true"><use href="#i-plus"></use></svg><span>新建</span></button>'
            + '<button class="grp-foot-btn" type="button" data-act="settings">'
            + '<svg class="icon" aria-hidden="true"><use href="#i-gear"></use></svg><span>设置</span></button>'
            + '</div>';
    }

    /* ---------------- 设置页：建仓日口径 ---------------- */
    /** 建仓日分段选择：以 D0 / D1 / D2 的收盘价作为建仓价，全部统计随之重算 */
    function entryDayCardHtml() {
        var current = quote.entryDayIndex();
        var options = [0, 1, 2].map(function (day) {
            var active = day === current;
            return '<button class="ed-opt' + (active ? ' is-active' : '') + '" type="button"'
                + ' data-act="entry-day" data-day="' + day + '"'
                + ' role="radio" aria-checked="' + (active ? 'true' : 'false') + '"'
                + ' aria-label="以 D' + day + ' 收盘价建仓">D' + day + '</button>';
        }).join('');
        return '<section class="sp-entry-card" aria-label="建仓日口径">'
            + '<div class="sp-entry-head">'
            + '<span class="sp-entry-title">建仓日</span>'
            + '<span class="sp-entry-sub">以该日收盘价作为建仓价</span>'
            + '</div>'
            + '<div class="sp-entry-seg" role="radiogroup" aria-label="选择建仓日">' + options + '</div>'
            + '<p class="sp-entry-note">D0 = 加入观察当天 · D1 = 观察日次日 · D2 = 第二个交易日。切换后列表与统计立即按新口径重算。</p>'
            + '</section>';
    }

    /* ---------------- 设置页：底部数据进出口 ---------------- */
    function settingsFootHtml() {
        var esc = util.escapeHTML;
        var backend = store.state.backend || '尚未写入';
        var summary = store.storageSummary ? store.storageSummary() : '数据保存在当前设备的浏览器中';
        var dotClass = backend === '保存失败' ? ' is-error' : '';
        return '<section class="sp-data-card" aria-label="本机数据与备份">'
            + '<div class="sp-data-actions">'
            + '<label class="grp-data-btn" title="从备份文件恢复">'
            + '<svg class="icon" aria-hidden="true"><use href="#i-import"></use></svg>'
            + '<span>导入备份</span>'
            + '<input class="grp-file" type="file" id="grpImportFile" aria-label="导入备份文件">'
            + '</label>'
            + '<button class="grp-data-btn" type="button" data-act="export" title="导出备份或分析报告">'
            + '<svg class="icon" aria-hidden="true"><use href="#i-export"></use></svg>'
            + '<span>导出数据</span>'
            + '</button>'
            + '</div>'
            + '<div class="sp-storage-info">'
            + '<span class="sp-storage-dot' + dotClass + '" aria-hidden="true"></span>'
            + '<div class="sp-storage-copy">'
            + '<div class="sp-storage-title">本机自动保存 <span>' + esc(backend) + '</span></div>'
            + '<p>' + esc(summary) + '</p>'
            + '</div>'
            + '</div>'
            + '<p class="sp-storage-note">数据保存在这枚主屏幕网页 App 的本机空间，不会自动同步到 Safari 标签页或其他设备。请始终从桌面图标进入；若 Safari 里已有记录，先导出 JSON，再在这里导入。建议定期备份；清除网站数据、删除网页 App 或更换域名 / http、https 后，都可能导致数据丢失。</p>'
            + '</section>';
    }

    function settingsHeadHtml() {
        return '<div class="grp-set-head">'
            + '<button class="grp-back" type="button" data-act="back" aria-label="返回分组列表">'
            + '<svg class="icon" aria-hidden="true"><use href="#i-chevron-left"></use></svg></button>'
            + '<span class="grp-set-title">分组设置</span>'
            + '<span class="grp-set-hint">长按拖动排序</span>'
            + '</div>';
    }

    /** 列表弹层：只做选择与新建入口 */
    function buildMenu() {
        var html = '';
        groups().forEach(function (group) { html += pickRowHtml(group); });
        html += listFootHtml();
        menu.innerHTML = html;
        focusPendingInput(menu);
    }

    /** 设置页：拖动排序 + 复制/改名/删除 + 导入导出，独立成页 */
    function buildSettings() {
        if (!spBody) return;
        var html = '';
        var pending = null;
        groups().forEach(function (group) {
            if (confirmId && group.id === confirmId) { pending = group; return; }
            html += settingsRowHtml(group);
        });
        html += pending ? confirmHtml(pending)
            : (importState ? importHtml() : entryDayCardHtml() + settingsFootHtml());
        spBody.innerHTML = html;
        focusPendingInput(spBody);
    }

    function focusPendingInput(host) {
        if (!focusInput) return;
        focusInput = false;
        var input = host.querySelector('.grp-input');
        if (input) {
            input.focus();
            if (edit && edit.kind === 'rename') input.select();
        }
    }

    function rebuild() { buildMenu(); buildSettings(); }

    /* ---------------- 开关 ---------------- */
    function setOpen(on) {
        on = !!on;
        if (on === open) return;
        open = on;

        menu.hidden = !open;
        root.classList.toggle('open', open);
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        var dock = util.el('bottomDock');
        if (dock) dock.classList.toggle('menu-open', open);

        if (open) {
            edit = null;
            confirmId = '';
            importState = null;
            focusInput = false;
            rebuild();
        } else {
            lastClose = Date.now();
            cancelDrag();
        }
    }

    /** 设置页：关分组弹层 → push 进来；返回则 pop 出去 */
    function setSettingsOpen(on) {
        on = !!on;
        if (on === settingsOpen) return;
        settingsOpen = on;
        if (!settingsPage) return;
        settingsPage.hidden = !on;
        /* 先解除 hidden 再在下一帧加 open，保证过渡动画能跑起来 */
        if (on) {
            rebuild();
            requestAnimationFrame(function () { settingsPage.classList.add('open'); });
        } else {
            settingsPage.classList.remove('open');
            edit = null;
            confirmId = '';
            importState = null;
            cancelDrag();
        }
    }

    /** 从弹层进入设置页：同一次手势里关弹层、开设置页 */
    function enterSettings() {
        setOpen(false);
        confirmId = '';
        setSettingsOpen(true);
    }

    function close() {
        edit = null;
        confirmId = '';
        importState = null;
        setOpen(false);
        setSettingsOpen(false);
    }

    /** 选完备份文件、校验通过后由 importer 调过来：把确认条放进设置页 */
    function previewImport(candidate) {
        importState = candidate;
        confirmId = '';
        if (!settingsOpen) setSettingsOpen(true);
        else rebuild();
    }

    function cancelImport() {
        importState = null;
        rebuild();
    }

    /* ---------------- 编辑 ---------------- */
    function flushEdit() {
        if (!edit) return true;
        var host = settingsOpen ? spBody : menu;
        var input = host && host.querySelector('.grp-input');
        var value = input ? input.value : '';
        return edit.kind === 'rename' ? commitRename(value) : commitCreate(value);
    }

    function commitRename(value) {
        if (!edit || edit.kind !== 'rename') return true;
        var id = edit.id;
        edit = null;

        var clean = String(value || '').trim();
        var changed = clean && store.renameGroup(id, clean);

        if (changed) {
            store.persist(false);
            render();
        } else {
            if (clean) util.showToast('分组名重复了，换一个');
            rebuild();
        }
        return !!changed;
    }

    function commitCreate(value) {
        if (!edit || edit.kind !== 'create') return true;
        edit = null;

        var clean = String(value || '').trim();
        if (!clean) { rebuild(); return false; }
        if (clean === store.FAVORITES_NAME) {
            util.showToast('「收藏」是系统分组，换一个名字');
            rebuild();
            return false;
        }

        var group = store.addGroup(clean);
        if (!group) { util.showToast('分组名重复了，换一个'); rebuild(); return false; }

        store.setActiveGroup(group.id);
        store.persist(false);
        rebuild();
        setOpen(false);
        if (BT.app) BT.app.render();
        util.showToast('已新建分组「' + group.name + '」');
        return true;
    }

    function cancelEdit() {
        edit = null;
        rebuild();
    }

    /* ---------------- 长按拖动排序 ---------------- */
    function rowHeight() {
        var row = spBody && spBody.querySelector('.grp-row--settings');
        return row ? row.offsetHeight + 4 : 60;
    }

    /** 把拖动行移动到指针当前位置对应的索引，其余行用 transform 让位 */
    function paintDrag(clientY) {
        if (!drag || !drag.active) return;
        var rows = spBody.querySelectorAll('.grp-row--settings:not(.is-ph)');
        var list = Array.prototype.slice.call(rows);
        var from = list.indexOf(drag.row);
        if (from < 0) return;

        drag.row.style.transform = 'translate3d(0,' + drag.dy.toFixed(1) + 'px,0)';
        drag.row.classList.add('is-dragging');

        var h = drag.height;
        var target = from + Math.round(drag.dy / h);
        target = Math.max(0, Math.min(list.length - 1, target));
        if (target !== from) {
            for (var i = 0; i < list.length; i++) {
                if (list[i] === drag.row) continue;
                var offset = 0;
                if (from < target && i > from && i <= target) offset = -h;
                else if (from > target && i >= target && i < from) offset = h;
                list[i].style.transform = offset ? 'translate3d(0,' + offset.toFixed(1) + 'px,0)' : '';
            }
            drag.target = list[target].dataset.gid;
        } else {
            drag.target = '';
            for (var j = 0; j < list.length; j++) {
                if (list[j] !== drag.row) list[j].style.transform = '';
            }
        }
    }

    function clearDragStyles() {
        var rows = spBody ? spBody.querySelectorAll('.grp-row--settings') : [];
        Array.prototype.forEach.call(rows, function (row) {
            row.style.transform = '';
            row.classList.remove('is-dragging');
        });
    }

    function cancelDrag() {
        if (drag && drag.timer) clearTimeout(drag.timer);
        drag = null;
        clearDragStyles();
    }

    function onPointerDown(event) {
        if (!settingsOpen || event.button > 0) return;
        var handle = event.target.closest('.grp-drag[data-act="drag"]');
        if (!handle) return;
        var row = handle.closest('.grp-row--settings');
        if (!row || !row.dataset.gid) return;
        if (edit || confirmId || importState) return;

        event.preventDefault();
        drag = {
            row: row,
            gid: row.dataset.gid,
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            dy: 0,
            height: rowHeight(),
            active: false,
            moved: false,
            target: '',
            timer: null
        };
        var self = drag;
        self.timer = setTimeout(function () {
            if (drag !== self) return;
            self.active = true;
            self.row.classList.add('is-drag-active');
            if (navigator.vibrate) navigator.vibrate(10);
        }, LONG_PRESS_MS);
    }

    function onPointerMove(event) {
        if (!drag || event.pointerId !== drag.pointerId) return;
        var dx = event.clientX - drag.startX;
        var dy = event.clientY - drag.startY;

        if (!drag.active) {
            /* 长按未到就明显移动：当作普通滚动，取消拖动 */
            if (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD) cancelDrag();
            return;
        }
        event.preventDefault();
        drag.moved = true;
        drag.dy = dy;
        paintDrag(event.clientY);
    }

    function onPointerUp() {
        if (!drag) return;
        var state = drag;
        cancelDrag();

        if (!state.active || !state.moved || !state.target) return;
        if (store.reorderGroup(state.gid, state.target)) {
            store.persist(false);
            rebuild();
        }
    }

    /* ---------------- 交互 ---------------- */
    function onMenuClick(event) {
        var actEl = event.target.closest('[data-act]');
        var rowEl = event.target.closest('.grp-row, .grp-confirm');

        if (actEl) {
            var act = actEl.dataset.act;
            var gid = rowEl ? rowEl.dataset.gid : '';

            if (act === 'back') { setSettingsOpen(false); return; }
            if (act === 'settings') { enterSettings(); return; }
            if (act === 'new') { edit = { kind: 'create', id: '' }; focusInput = true; rebuild(); return; }
            if (act === 'export') {
                /* 系统分享面板必须在用户手势的同一个任务里触发 */
                setOpen(false);
                if (BT.exporter) BT.exporter.run();
                return;
            }
            if (act === 'import-cancel') { cancelImport(); return; }
            if (act === 'import-merge' || act === 'import-replace') {
                var candidate = importState;
                importState = null;
                if (!candidate || !BT.importer) { rebuild(); return; }
                BT.importer.apply(candidate, act === 'import-replace' ? 'replace' : 'merge');
                return;
            }
            if (act === 'entry-day') {
                var day = Number(actEl.dataset.day);
                if (day === 0 || day === 1 || day === 2) {
                    if (quote.setEntryDay(day) === day) {
                        rebuild();
                        if (BT.app) BT.app.render();   // 列表与统计按新口径重算
                        util.showToast('建仓日已设为 D' + day + ' 收盘价');
                    }
                }
                return;
            }
            if (act === 'drag') return;   // 拖动交给 pointer 事件
            if (act === 'rename') { edit = { kind: 'rename', id: gid }; focusInput = true; rebuild(); return; }
            if (act === 'copy') {
                var copy = store.duplicateGroup(gid);
                if (copy) {
                    store.setActiveGroup(copy.id);
                    store.persist(false);
                    rebuild();
                    if (BT.app) BT.app.render({ scrollActive: true });
                    util.showToast('已复制为「' + copy.name + '」并切换');
                } else {
                    util.showToast('复制失败，组名放不下了');
                }
                return;
            }
            if (act === 'remove') { confirmId = gid; rebuild(); return; }
            if (act === 'del-cancel') { confirmId = ''; rebuild(); return; }
            if (act === 'del-ok') {
                var group = store.groupById(gid);
                confirmId = '';
                if (group && store.removeGroup(gid)) {
                    store.persist(false);
                    rebuild();
                    if (BT.app) BT.app.render();
                    util.showToast('已删除分组「' + group.name + '」');
                } else {
                    util.showToast('至少要保留一个分组');
                }
                return;
            }
            return;
        }

        var pick = event.target.closest('.grp-pick');
        if (pick && rowEl && !confirmId && !importState) {
            var target = rowEl.dataset.gid;
            if (target !== store.activeGroupId()) {
                store.setActiveGroup(target);
                store.persist(false);
                if (BT.app) BT.app.render({ scrollActive: true });
            }
            setOpen(false);
            btn.focus();
        }
    }

    function onMenuKey(event) {
        if (event.key !== 'Enter' && event.key !== 'Escape') return;
        if (isComposing(event)) return;

        var input = event.target;
        if (!input || !input.classList || !input.classList.contains('grp-input')) return;

        event.preventDefault();
        event.stopPropagation();

        if (event.key === 'Escape') { cancelEdit(); return; }
        flushEdit();
    }

    function onDocPointerDown(event) {
        if (settingsOpen) return; // 设置页是全屏页面，点空白不关闭
        if (!open) return;
        if (root.contains(event.target) || menu.contains(event.target)) return;
        flushEdit();
        setOpen(false);
    }

    function onDocKey(event) {
        if (event.key !== 'Escape') return;
        if (settingsOpen) {
            if (edit) { cancelEdit(); return; }
            if (confirmId) { confirmId = ''; rebuild(); return; }
            if (importState) { importState = null; rebuild(); return; }
            setSettingsOpen(false);
            return;
        }
        if (!open) return;
        if (edit) { cancelEdit(); return; }
        if (confirmId) { confirmId = ''; rebuild(); return; }
        if (importState) { importState = null; rebuild(); return; }
        setOpen(false);
        btn.focus();
    }

    /* ---------------- 渲染 ---------------- */
    function render() {
        if (!nameEl) return;
        var group = store.activeGroup();
        var name = group ? group.name : '分组';
        nameEl.textContent = name;
        btn.setAttribute('aria-label', '当前分组「' + name + '」，点击切换或管理分组');
        if (btn.title !== name) btn.title = name;
        if (open) rebuild();
    }

    function bindEvents() {
        if (bound) return;
        bound = true;

        root = util.el('groupSwitch');
        btn = util.el('groupBtn');
        nameEl = util.el('groupBtnName');
        menu = util.el('groupMenu');
        settingsPage = util.el('settingsPage');
        spBody = util.el('spBody');
        if (!root || !btn || !menu) return;

        btn.addEventListener('click', function (event) {
            event.stopPropagation();
            if (BT.app && BT.app.activeTab && BT.app.activeTab() !== 'feed') {
                BT.app.setTab('feed');
                return;
            }
            if (Date.now() - lastClose < 320) return;
            setOpen(!open);
        });

        menu.addEventListener('click', onMenuClick);
        menu.addEventListener('keydown', onMenuKey);
        if (settingsPage) {
            settingsPage.addEventListener('click', onMenuClick);
            settingsPage.addEventListener('keydown', onMenuKey);
            settingsPage.addEventListener('pointerdown', onPointerDown);
            util.el('spBack').addEventListener('click', function () { setSettingsOpen(false); });
        }
        document.addEventListener('pointermove', onPointerMove, { passive: false });
        document.addEventListener('pointerup', onPointerUp);
        document.addEventListener('pointercancel', onPointerUp);
        document.addEventListener('pointerdown', onDocPointerDown, true);
        document.addEventListener('keydown', onDocKey);
    }

    BT.groups = {
        render: render,
        bindEvents: bindEvents,
        close: close,
        previewImport: previewImport,
        cancelImport: cancelImport,
        isOpen: function () { return open || settingsOpen; },
        isSettingsOpen: function () { return settingsOpen; }
    };
})(window.BT);
