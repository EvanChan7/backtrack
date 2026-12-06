/* ============================================================
   features/add-stock.js — 录入推荐
   ------------------------------------------------------------
   流程：输入代码/名称 → 用行情检索接口校验（拿到真实名称与 secid）
        → 保存 → 立刻同步前复权日线 → 列表逐行回填。
   校验失败会直接拦下：宁可不保存，也不写入一个查不到的「标的」。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;
    var store = BT.store;

    var modal = null;
    var sheet = null;
    var bound = false;
    var submitting = false;
    var identifyToken = 0;
    var kbdBound = false;
    var kbdShift = 0;        // 当前已写入 --kbd-shift 的位移
    var chaseTimer = 0;      // 键盘追帧循环的 rAF id
    var chaseDeadline = 0;   // 追帧循环截止时间
    var KEYBOARD_GAP = 8;    // 卡片底边与键盘上沿的目标间距

    /** 把 ISO 日期同时写进隐藏域和可见文案（提交逻辑仍只读 #inputDate.value） */
    function setDate(iso) {
        util.el('inputDate').value = iso;
        util.el('inputDateText').textContent = iso;
    }

    function open() {
        // 收藏组是系统组，只能从详情页星标进入，不接收手工录入
        if (store.activeGroupId() === store.FAVORITES_ID) {
            util.showToast('「收藏」只能从详情页点星标添加');
            return;
        }
        setDate(store.state.selectedDate || util.todayISO());
        showHint('');

        modal.classList.add('active');
        var dock = util.el('bottomDock');
        if (dock) dock.classList.add('add-open');

        /* 用户要求默认激活代码/名称输入框：一打开就能打字。
           用 preventScroll 避免聚焦瞬间页面跳动（键盘随后由 visualViewport 接管）。 */
        var input = util.el('inputStock');
        try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
        syncKeyboard();
        chaseKeyboard(800);
    }

    function setShift(px) {
        kbdShift = px;
        sheet.style.setProperty('--kbd-shift', px.toFixed(1) + 'px');
    }

    /**
     * 键盘弹起时把卡片顶上去，底边始终落在「键盘上沿 - 8px」。
     * iOS 26 Safari 的键盘只缩 visualViewport、不动布局视口（WebKit #304976），
     * 且动画期间 resize/scroll 事件值滞后、不连续——只靠事件回调写一次位移，
     * 卡片会停在半路。这里改成几何目标驱动：
     *   键盘上沿（布局视口坐标）= vv.offsetTop + vv.height
     *   卡片未位移时的底边 = rect.bottom + 当前位移（rect 含 transform，先还原）
     * 卡片自身的 margin（8px + 底部安全区）已体现在 rect 里，
     * 键盘上方统一留 KEYBOARD_GAP，安全区那截自动被抵消。
     */
    function syncKeyboard() {
        if (!sheet || !window.visualViewport) return;
        var vv = window.visualViewport;
        var keyboardTop = vv.offsetTop + vv.height;
        var baseBottom = sheet.getBoundingClientRect().bottom + kbdShift;
        setShift(Math.max(0, baseBottom - keyboardTop + KEYBOARD_GAP));
    }

    /**
     * 键盘动画约 300–400ms，期间 iOS 的事件值滞后且不连续。
     * 触发后用 rAF 逐帧采样到截止时间，期间关掉 transform 过渡逐帧贴合，
     * 结束后恢复过渡——卡片全程贴住键盘，不会先跳一下再归位。
     */
    function chaseKeyboard(ms) {
        if (!sheet) return;
        chaseDeadline = Math.max(chaseDeadline, Date.now() + ms);
        sheet.classList.add('kbd-chasing');
        if (chaseTimer) return;
        (function step() {
            syncKeyboard();
            if (Date.now() < chaseDeadline) {
                chaseTimer = requestAnimationFrame(step);
            } else {
                chaseTimer = 0;
                sheet.classList.remove('kbd-chasing');
            }
        })();
    }

    function bindKeyboard() {
        if (kbdBound || !window.visualViewport) return;
        kbdBound = true;
        var onViewport = function () {
            syncKeyboard();
            chaseKeyboard(320);
        };
        window.visualViewport.addEventListener('resize', onViewport);
        window.visualViewport.addEventListener('scroll', onViewport);
        window.addEventListener('resize', onViewport, { passive: true });
    }

    function close() {
        BT.actionSheet.close();
        modal.classList.remove('active');
        var dock = util.el('bottomDock');
        if (dock) dock.classList.remove('add-open');
        util.el('inputStock').value = '';
        showHint('');
        /* 键盘若还开着，先停掉追帧循环并归零位移，避免下次打开时卡片停在半空 */
        if (chaseTimer) { cancelAnimationFrame(chaseTimer); chaseTimer = 0; }
        chaseDeadline = 0;
        if (sheet) {
            sheet.classList.remove('kbd-chasing');
            setShift(0);
        }
        try { util.el('inputStock').blur(); } catch (e) { /* 忽略 */ }
    }

    /** 打开三列滚轮选择日期 */
    function openPicker() {
        BT.dateWheel.open(util.el('inputDate').value || util.todayISO(), setDate);
    }

    function showHint(text, tone) {
        var hint = util.el('stockHint');
        hint.textContent = text || '';
        hint.hidden = !text;
        hint.className = 'form-hint form-hint--inline' + (tone ? ' is-' + tone : '');
    }

    /** 识别用户输入，返回 { code, name, secid, verified } */
    function identify(raw) {
        var token = ++identifyToken;
        showHint('正在识别…');

        return BT.market.resolve(raw).then(function (info) {
            if (token === identifyToken) {
                showHint(info.name + ' · ' + info.code + (info.verified ? '' : '（接口未校验）'));
            }
            return info;
        }, function (error) {
            if (token === identifyToken) {
                showHint(error && error.message ? error.message : '未能识别该标的', 'error');
            }
            throw error;
        });
    }

    function submit(button) {
        if (submitting) return;

        var date = util.el('inputDate').value;
        var query = util.el('inputStock').value.trim();
        var group = store.activeGroup();
        var groupId = store.activeGroupId();

        if (!date || !query) { util.showToast('请选择日期并输入股票代码或名称'); return; }
        if (!util.isValidISODate(date)) { util.showToast('日期无效，请重新选择'); return; }
        if (date > util.todayISO()) { util.showToast('推荐日期不能晚于今天'); return; }
        if (query.length > 40) { util.showToast('股票名称或代码最多输入 40 个字符'); return; }

        submitting = true;
        if (button) button.disabled = true;

        identify(query).then(function (info) {
            if (store.hasDuplicate(date, info.code, info.name)) {
                throw { userMessage: '「' + (group ? group.name : '当前分组') + '」这一天已经有这只标的了' };
            }

            var stock = {
                id: util.makeId(),
                name: info.name,
                code: info.code,
                secid: info.secid,
                recDate: date,
                track: [],
                syncState: 'loading',
                pendingMarketData: true
            };

            store.addStock(date, stock, groupId);
            store.setSelectedDate(date);

            return store.persist(false).then(function (ok) {
                close();
                BT.app.render({ scrollActive: true });
                util.showToast(ok ? '已保存，正在同步行情…' : '记录仅保留在当前页面，刷新后会丢失');

                // 保存后立刻补一次行情，列表只替换这一行，不重排整页
                BT.market.ensureSeries(stock).then(function () {
                    BT.feed.updateRow(stock);
                }, function () {
                    BT.feed.updateRow(stock);
                    util.showToast('行情暂未取到，稍后会自动重试');
                });
            });
        }).catch(function (error) {
            var message = (error && (error.userMessage || error.message)) || '保存失败，请重试';
            util.showToast(message);
        }).then(function () {
            submitting = false;
            if (button) button.disabled = false;
        });
    }

    function bindEvents() {
        if (bound) return;
        bound = true;

        modal = util.el('addModal');
        sheet = util.el('addSheet');
        bindKeyboard();

        // 点击遮罩关闭
        modal.addEventListener('click', function (event) {
            if (event.target === modal) close();
        });

        util.el('fabAdd').addEventListener('click', open);
        util.el('inputDateBtn').addEventListener('click', openPicker);
        util.el('btnConfirmAdd').addEventListener('click', function () { submit(this); });

        // 键盘每次弹起都要重新追一遍（日期滚轮关闭后焦点回来时也会触发）
        util.el('inputStock').addEventListener('focus', function () {
            chaseKeyboard(800);
        });
        // 离开输入框时做一次识别，用户能立刻确认「查到的是不是这只票」
        util.el('inputStock').addEventListener('blur', function () {
            chaseKeyboard(500);
            var raw = this.value.trim();
            if (!raw || submitting) return;
            identify(raw).catch(function () { /* 提示已在 showHint 中给出 */ });
        });
        util.el('inputStock').addEventListener('keydown', function (event) {
            if (event.key === 'Enter') { event.preventDefault(); submit(util.el('btnConfirmAdd')); }
        });
    }

    BT.addStock = { open: open, close: close, bindEvents: bindEvents };
})(window.BT);
