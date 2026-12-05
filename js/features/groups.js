/* ============================================================
   features/groups.js — 分组切换（底部 Dock 内的向上弹层）
   ------------------------------------------------------------
   触发按钮显示当前分组名；弹层里可以切组、重命名、删除，底部「新建分组」。
   样式与交互对齐 radar_split_mobile 的自选分组：向上弹出、打勾、只有可点的东西。
   状态改动全部交给 store，这里只管 DOM 与交互。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;
    var store = BT.store;

    var root = null;
    var btn = null;
    var nameEl = null;
    var menu = null;

    var open = false;
    var bound = false;       // 事件只绑一次
    var edit = null;         // 行内编辑中：{ kind: 'rename' | 'create', id }
    var confirmId = '';      // 删除确认中的分组 id
    var importState = null;  // 待确认的导入：{ fileName, info, payload }
    var focusInput = false;  // 刚进入编辑态：重建后把焦点放进输入框
    var lastClose = 0;       // 刚关闭的时间戳：防止关面板那一下又被触发按钮打开

    function groups() { return store.groups(); }
    function isComposing(event) {
        return event.isComposing || event.keyCode === 229;
    }

    /* ---------------- 面板 HTML ---------------- */
    function rowHtml(group) {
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

        /* 系统组（收藏）不给复制/改名/删除，但仍占住三个图标位，避免右侧只数换位；
           普通分组只剩一个时不给删除按钮（分组至少要留一个）。 */
        var del = system || groups().length <= 1
            ? '<span class="grp-ico is-ph" aria-hidden="true"></span>'
            : '<button class="grp-ico" type="button" data-act="remove"'
                + ' aria-label="删除「' + esc(group.name) + '」" title="删除分组（组内记录一并删除）">'
                + '<svg class="icon" aria-hidden="true"><use href="#i-close"></use></svg></button>';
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

        return '<div class="grp-row' + (active ? ' active' : '') + (system ? ' is-system' : '')
            + '" data-gid="' + esc(group.id) + '"'
            + (system ? ' title="收藏分组，不可修改"' : '') + '>'
            + '<button class="grp-pick" type="button" role="radio" aria-checked="' + (active ? 'true' : 'false') + '">'
            + '<span class="grp-check" aria-hidden="true"><svg class="icon"><use href="#i-check"></use></svg></span>'
            + '<span class="grp-name">' + esc(group.name) + '</span>'
            /* 只数固定占位：空组显示 0，行与行之间的数字列才不会左右跳 */
            + '<span class="grp-n">' + count + '</span>'
            + '</button>'
            + copy
            + rename
            + del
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

    /* 导入确认：就地展开，不另开浮层。
       只有「本地已经有数据」时才出现 —— 空库说明是刚换的设备，直接整份恢复更符合直觉 */
    function importHtml() {
        var esc = util.escapeHTML;
        var info = importState.info;
        var name = importState.fileName;
        if (name.length > 22) name = name.slice(0, 21) + '…';

        var line = info.groups + ' 个分组 · ' + info.records + ' 条记录'
            + (info.favorites ? ' · 收藏 ' + info.favorites + ' 只' : '');

        return '<div class="grp-confirm grp-confirm--import">'
            + '<p class="grp-ctitle">' + esc(line) + '</p>'
            /* 三行以内必须说完：面板最宽 330px（320 屏上约 296px），
               多一个字就会折出孤字行，比少说一句难看得多 */
            + '<p class="grp-csub">' + esc(name) + ' · 本地已有 ' + store.totalRecords() + ' 条'
            + '<br>合并只补新的，覆盖整份替换</p>'
            + '<div class="grp-cbtns">'
            + '<button class="grp-mini" type="button" data-act="import-cancel">取消</button>'
            + '<button class="grp-mini is-go" type="button" data-act="import-merge">合并</button>'
            + '<button class="grp-mini is-danger" type="button" data-act="import-replace">覆盖</button>'
            + '</div>'
            + '</div>';
    }

    function footHtml() {
        if (edit && edit.kind === 'create') {
            return '<div class="grp-row grp-row--edit">'
                + '<input class="grp-input" type="text" maxlength="' + store.GROUP_NAME_MAX + '"'
                + ' placeholder="新分组名称" aria-label="新分组名称">'
                + '</div>';
        }
        return '<button class="grp-new" type="button" data-act="new">'
            + '<svg class="icon" aria-hidden="true"><use href="#i-plus"></use></svg>新建分组</button>'
            /* 数据进出口：一对等宽按钮，上方一道发丝线把它和「新建分组」分开。
               导入是 <label> 套着透明 file input —— 用户点到的是 input 本身，
               iOS 上才会真的把文件交过来（详见 importer.js 顶部注释）。 */
            + '<div class="grp-data">'
            + '<label class="grp-data-btn" title="从备份文件恢复">'
            + '<svg class="icon" aria-hidden="true"><use href="#i-import"></use></svg>'
            + '<span>导入</span>'
            /* 不写 accept：iOS 的「文件」里按扩展名过滤时，.json 有可能被置灰，
               选不中就彻底走不通了。宁可不筛，选错文件校验会明确告诉你。 */
            + '<input class="grp-file" type="file" id="grpImportFile" aria-label="导入备份文件">'
            + '</label>'
            + '<button class="grp-data-btn" type="button" data-act="export" title="导出备份或分析报告">'
            + '<svg class="icon" aria-hidden="true"><use href="#i-export"></use></svg>'
            + '<span>导出</span>'
            + '</button>'
            + '</div>';
    }

    function build() {
        var html = '';
        var pending = null;

        groups().forEach(function (group) {
            if (confirmId && group.id === confirmId) { pending = group; return; }
            html += rowHtml(group);
        });

        /* 确认条放最后：它比普通行高，插在列表中间会把整张面板顶来顶去 */
        html += pending ? confirmHtml(pending) : (importState ? importHtml() : footHtml());
        menu.innerHTML = html;

        if (focusInput) {
            focusInput = false;
            var input = menu.querySelector('.grp-input');
            if (input) {
                input.focus();
                if (edit && edit.kind === 'rename') input.select();
            }
        }
    }

    function rebuild() { build(); }

    /* ---------------- 开关 ---------------- */
    function setOpen(on) {
        on = !!on;
        if (on === open) return;
        open = on;

        menu.hidden = !open;
        root.classList.toggle('open', open);
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        // 整条胶囊一起变亮，按钮内部不再套一层带留边的高亮块
        var dock = util.el('bottomDock');
        if (dock) dock.classList.toggle('menu-open', open);

        if (open) {
            focusInput = false;
            rebuild();
        } else {
            lastClose = Date.now();
        }
    }

    function close() {
        edit = null;
        confirmId = '';
        importState = null;
        setOpen(false);
    }

    /** 选完备份文件、校验通过后由 importer 调过来：把确认条放进面板 */
    function previewImport(candidate) {
        importState = candidate;
        confirmId = '';
        if (!open) setOpen(true);
        else rebuild();
    }

    /** 放弃这次导入，回到常态页脚 */
    function cancelImport() {
        importState = null;
        rebuild();
    }

    /* ---------------- 编辑 ---------------- */
    function flushEdit() {
        if (!edit) return true;
        var input = menu.querySelector('.grp-input');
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
            render();          // 改的可能是当前分组：Dock 上的名字要同步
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
        if (!clean) { rebuild(); return false; }     // 空名字就是取消，不建「分组 1」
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

    /* ---------------- 交互 ---------------- */
    function onMenuClick(event) {
        var actEl = event.target.closest('[data-act]');
        var rowEl = event.target.closest('.grp-row, .grp-confirm');

        if (actEl) {
            var act = actEl.dataset.act;
            var gid = rowEl ? rowEl.dataset.gid : '';

            if (act === 'new') { edit = { kind: 'create', id: '' }; focusInput = true; rebuild(); return; }
            if (act === 'export') {
                /* 同步触发：系统分享面板必须在用户手势的同一个任务里弹出，
                   中间夹一个 setTimeout 会丢掉手势，iOS 会直接拒绝分享 */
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
            if (act === 'rename') { edit = { kind: 'rename', id: gid }; focusInput = true; rebuild(); return; }
            if (act === 'copy') {
                var copy = store.duplicateGroup(gid);
                if (copy) {
                    /* 复制完直接落到新组：用户复制多半就是想在新组里改，
                       让他自己再去菜单里翻一遍等于多做一步 */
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
        if (isComposing(event)) return;      // 输入法选字的回车不算提交

        var input = event.target;
        if (!input || !input.classList || !input.classList.contains('grp-input')) return;

        event.preventDefault();
        event.stopPropagation();

        if (event.key === 'Escape') { cancelEdit(); return; }
        flushEdit();
    }

    /* 点面板外面：先把正在敲的名字落盘，再收起 */
    function onDocPointerDown(event) {
        if (!open) return;
        // 菜单已移出 groupSwitch，这里要额外放行菜单内部点击
        if (root.contains(event.target) || menu.contains(event.target)) return;
        flushEdit();
        setOpen(false);
    }

    function onDocKey(event) {
        if (!open || event.key !== 'Escape') return;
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
        if (!root || !btn || !menu) return;

        btn.addEventListener('click', function (event) {
            event.stopPropagation();
            // Dock 是页面切换器：在统计页点「分组」先回到记录流，
            // 回到记录流后才展开分组菜单（和参考项目的标签切换一致）。
            if (BT.app && BT.app.activeTab && BT.app.activeTab() !== 'feed') {
                BT.app.setTab('feed');
                return;
            }
            if (Date.now() - lastClose < 320) return;   // 刚被「新建分组」关掉，这一下不要又打开
            setOpen(!open);
        });

        menu.addEventListener('click', onMenuClick);
        menu.addEventListener('keydown', onMenuKey);
        /* pointerdown 而不是 click：点页面别处时面板立刻收起，不用等 mouseup */
        document.addEventListener('pointerdown', onDocPointerDown, true);
        document.addEventListener('keydown', onDocKey);
    }

    BT.groups = {
        render: render,
        bindEvents: bindEvents,
        close: close,
        previewImport: previewImport,
        cancelImport: cancelImport,
        isOpen: function () { return open; }
    };
})(window.BT);
