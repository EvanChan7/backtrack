/* ============================================================
   features/importer.js — 导入备份（换手机 / 换浏览器）
   ------------------------------------------------------------
   流程：分组菜单里的「导入」→ 选 .json → 校验 → 给出规模 → 落库。

   为什么「导入」是一个 <label> 套 <input type="file">：
     iOS 的 WKWebView（夸克这类内嵌浏览器）只认「手指真的点在 input 上」。
     display:none / pointer-events:none 的 input，程序点它也会弹选择器，
     但选完不派发 change —— 表现就是「点了没反应」（截图识别踩过这个坑）。
     所以这里把 input 透明铺满整颗按钮，用户点到的是 input 本身，
     属于真实手势激活；再叠一个 focus / visibilitychange 兜底读 files，
     双重保险，事件被吞也能拿到文件。

   合并还是覆盖：
     本地一条记录都没有（新浏览器 / 刚换设备）→ 直接整份恢复，不问。
     本地已有数据 → 面板里就地确认，合并不动老数据，覆盖整份替换。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;
    var store = BT.store;

    /* 2000 只标的 × D0…D15 的完整备份可能达到数 MB，留出足够导入空间 */
    var MAX_BYTES = 32 * 1024 * 1024;
    var bound = false;

    function reasonText(reason) {
        if (reason === 'foreign') return '这不是 BackTrack 的备份文件';
        if (reason === 'broken') return '备份文件已损坏，没法恢复';
        return '这个文件里没有可导入的数据';
    }

    function readText(file) {
        return new Promise(function (resolve, reject) {
            var reader = new FileReader();
            reader.onload = function () { resolve(String(reader.result || '')); };
            reader.onerror = function () { reject(new Error('文件读不出来，换一个再试')); };
            reader.readAsText(file);
        });
    }

    function parseJSON(text) {
        try { return JSON.parse(text); } catch (error) { return null; }
    }

    /** 清掉这一次的选择，让同一个文件还能再选第二遍（change 只在值变了才触发） */
    function resetInput() {
        var input = util.el('grpImportFile');
        if (!input) return;
        delete input.dataset.taken;
        try { input.value = ''; } catch (error) { /* 个别浏览器不让清，忽略 */ }
    }

    function handleFile(file) {
        if (!file) return;

        if (file.size > MAX_BYTES) {
            util.showToast('文件太大，不像是回测备份');
            resetInput();
            return;
        }

        readText(file).then(function (text) {
            var payload = parseJSON(text);
            var info = store.inspectBackup(payload);

            if (!info.ok) {
                util.showToast(reasonText(info.reason));
                resetInput();
                return;
            }

            if (!info.records && !info.groups) {
                util.showToast('这份备份是空的');
                resetInput();
                return;
            }

            var candidate = {
                fileName: file.name || '备份文件',
                info: info,
                payload: payload
            };

            /* 本地没有任何记录 = 新浏览器，答案只有一个：整份恢复。
               这时不弹任何确认，导入完就是导出前那一刻的样子。 */
            if (!store.totalRecords()) {
                apply(candidate, 'replace');
                return;
            }

            if (BT.groups && BT.groups.previewImport) BT.groups.previewImport(candidate);
        }).catch(function (error) {
            util.showToast(error && error.message ? error.message : '文件读不出来');
            resetInput();
        });
    }

    /**
     * 真正落库。
     * @param {Object} candidate { fileName, info, payload }
     * @param {String} mode      'replace' | 'merge'
     */
    function apply(candidate, mode) {
        var result = store.importBackup(candidate.payload, mode);
        if (!result.ok) {
            util.showToast(reasonText(result.reason));
            if (BT.groups) BT.groups.close();
            return false;
        }

        var savePromise = store.persist(false);

        if (BT.groups) BT.groups.close();
        if (BT.app) {
            if (BT.app.activeTab && BT.app.activeTab() !== 'feed' && BT.app.setTab) BT.app.setTab('feed');
            else BT.app.render();
        }

        var message;
        if (!result.records) {
            message = result.skipped ? '备份里的记录本地都有了' : '没有可导入的记录';
        } else if (mode === 'replace') {
            message = '已恢复 ' + result.groups + ' 个分组、' + result.records + ' 条记录';
        } else {
            message = '已合并 ' + result.records + ' 条记录'
                + (result.skipped ? '，跳过 ' + result.skipped + ' 条重复' : '');
        }

        return Promise.resolve(savePromise).then(function (saved) {
            if (!saved) {
                util.showToast('数据已载入当前页面，但未能可靠写入本机；请立即导出 JSON 备份');
                return false;
            }
            util.showToast(message);
            return true;
        }, function () {
            util.showToast('数据已载入当前页面，但保存失败；请立即导出 JSON 备份');
            return false;
        });
    }

    /** 一个 input 只处理一次：change 与 input 可能都派发，兜底也可能再触发 */
    function drain(input) {
        if (!input || !input.files || !input.files[0]) return;
        if (input.dataset.taken) return;
        input.dataset.taken = '1';
        handleFile(input.files[0]);
    }

    function bindEvents() {
        var menu = util.el('groupMenu');
        var settings = util.el('settingsPage');
        if ((!menu && !settings) || bound) return;
        bound = true;

        /* 导入 input 实际位于独立全屏 settingsPage，而不是 groupMenu。
           两个容器都代理，兼容旧版菜单结构与当前设置页结构；重绘 input 不会丢监听。 */
        [menu, settings].filter(Boolean).forEach(function (host) {
            host.addEventListener('change', function (event) {
                if (event.target && event.target.id === 'grpImportFile') drain(event.target);
            });
            host.addEventListener('input', function (event) {
                if (event.target && event.target.id === 'grpImportFile') drain(event.target);
            });
        });

        /* 从「文件」App 回来以后补一刀：有的 WebView 不派发 change，
           但 input.files 已经填好了，谁先到谁触发 */
        function nudge() {
            setTimeout(function () { drain(util.el('grpImportFile')); }, 600);
        }
        window.addEventListener('focus', nudge);
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) nudge();
        });
        window.addEventListener('pageshow', nudge);
    }

    BT.importer = {
        bindEvents: bindEvents,
        apply: apply,
        reasonText: reasonText
    };
})(window.BT);
