/**
 * Room drawer: a home view, its pickers, the room list and the speaker map. The list and the map are views
 * of the existing selects; they read them and set them with a change event.
 */
(function initRoomDrawer() {
  const $ = (id) => document.getElementById(id);
  const spaceSelect = $("ashSpaceSelect");
  const roomSearch = $("roomSearch");
  const roomList = $("roomList");
  const sortBtn = $("roomSort");
  const map = $("speakerMap");
  const speakers = [
    { select: $("ashFlAzimSelect"), side: -1, label: "L" },
    { select: $("ashFrAzimSelect"), side: 1, label: "R" }
  ];

  const panel = document.querySelector('.drawer-body > [data-drawer-panel="room"]');
  const back = $("roomBack");
  let view = "home";
  function show(name) {
    const from = view;
    view = name;
    back.hidden = name === "home";
    for (const el of panel.querySelectorAll("[data-room-panel]")) el.hidden = el.dataset.roomPanel !== name;
    panel.parentElement.scrollTop = 0;
    syncRoom();
    if (name === "space") roomSearch.focus();
    else if (name !== "home") back.focus();
    else if (from !== "home") panel.querySelector(`[data-room-open="${from}"]`).focus();
  }
  for (const btn of panel.querySelectorAll("[data-room-open]")) btn.addEventListener("click", () => show(btn.dataset.roomOpen));
  back.addEventListener("click", () => show("home"));

  function setSelect(select, value) {
    if (select.value === value) return;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // --- Room list ---
  let shownRoom = null;
  const parseRoom = (option) => {
    const m = option.textContent.match(/^(\S+) — (.*?)(?: \(RT60 ~([\d.]+)s\))?$/);
    return { id: option.value, name: m ? m[2] : option.textContent, rt60: m && m[3] ? parseFloat(m[3]) : null };
  };
  const SORT_KEY = "mybrirRoomSort";
  const SORTS = { none: "RT60", asc: "RT60 ↑", desc: "RT60 ↓" };
  let sort = "none";
  try { if (SORTS[localStorage.getItem(SORT_KEY)]) sort = localStorage.getItem(SORT_KEY); } catch (_) {}
  function buildList() {
    sortBtn.textContent = SORTS[sort];
    sortBtn.dataset.sort = sort;
    shownRoom = null;
    roomList.textContent = "";
    const rooms = Array.from(spaceSelect.options, parseRoom);
    if (sort !== "none") {
      const dir = sort === "asc" ? 1 : -1;
      // Rooms without an RT60 stay last either way.
      rooms.sort((a, b) => (a.rt60 === null) - (b.rt60 === null) || dir * (a.rt60 - b.rt60));
    }
    for (const room of rooms) {
      const row = document.createElement("button");
      row.type = "button";
      row.setAttribute("role", "option");
      row.dataset.room = room.id;
      row.title = room.id;
      const [place, ...source] = room.name.split(", ");
      const name = document.createElement("span");
      name.textContent = place;
      if (source.length) {
        const from = document.createElement("small");
        from.textContent = `  ${source.join(", ")}`;
        name.append(from);
      }
      const time = document.createElement("span");
      time.textContent = room.rt60 === null ? "" : `${room.rt60.toFixed(2)} s`;
      row.append(name, time);
      roomList.append(row);
    }
    filterList();
    syncRoom();
  }
  function filterList() {
    const q = roomSearch.value.trim().toLowerCase();
    let shown = 0;
    for (const row of roomList.children) {
      row.hidden = !`${row.dataset.room} ${row.textContent}`.toLowerCase().includes(q);
      if (!row.hidden) shown++;
    }
    $("roomListEmpty").hidden = shown > 0;
  }
  function syncRoom() {
    for (const row of roomList.children) {
      const on = row.dataset.room === spaceSelect.value;
      row.setAttribute("aria-selected", String(on));
      if (on && shownRoom !== row && view === "space" && roomList.clientHeight) {
        shownRoom = row;
        roomList.scrollTop = row.offsetTop - roomList.clientHeight / 2;
      }
    }
  }
  roomSearch.addEventListener("input", filterList);
  sortBtn.addEventListener("click", () => {
    sort = { none: "asc", asc: "desc", desc: "none" }[sort];
    try { localStorage.setItem(SORT_KEY, sort); } catch (_) {}
    buildList();
    if (sort !== "none") roomList.scrollTop = 0;
  });
  roomList.addEventListener("click", (e) => {
    const row = e.target.closest("[data-room]");
    if (!row) return;
    shownRoom = row;
    setSelect(spaceSelect, row.dataset.room);
  });
  roomList.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowDown" ? "nextElementSibling" : e.key === "ArrowUp" ? "previousElementSibling" : null;
    if (!step) return;
    e.preventDefault();
    let row = e.target[step];
    while (row && row.hidden) row = row[step];
    if (row) row.focus();
  });

  // --- Speaker map: front half circle, listener at the bottom centre ---
  const CX = 164, CY = 150, R = 118;
  const angleOf = (value, side) => (side < 0 ? Number(value) : (360 - Number(value)) % 360);
  const point = (deg, side, r) => {
    const a = (deg * Math.PI) / 180;
    return [CX + side * r * Math.sin(a), CY - r * Math.cos(a)];
  };
  function drawMap() {
    let svg = `<svg viewBox="0 0 328 172" aria-hidden="true"><path class="map-line" d="M${CX - R} ${CY}A${R} ${R} 0 0 1 ${CX + R} ${CY}"/>`;
    for (const side of [-1, 1]) {
      for (const deg of [0, 30, 60, 90]) {
        const [x1, y1] = point(deg, side, R - 4), [x2, y2] = point(deg, side, R + 4);
        svg += `<path class="map-line" d="M${x1} ${y1}L${x2} ${y2}"/>`;
      }
    }
    svg += `<circle class="map-head" cx="${CX}" cy="${CY}" r="9"/><path class="map-head" d="M${CX - 4} ${CY - 8}L${CX} ${CY - 14}L${CX + 4} ${CY - 8}"/>`;
    for (const s of speakers) {
      const deg = angleOf(s.select.value, s.side);
      const [x, y] = point(deg, s.side, R);
      const [tx, ty] = point(deg, s.side, R - 26);
      svg += `<path class="map-ray" d="M${CX} ${CY}L${x} ${y}"/><rect class="map-speaker" x="${x - 7}" y="${y - 7}" width="14" height="14" transform="rotate(${s.side * deg} ${x} ${y})"/><text x="${tx}" y="${ty + 4}">${s.label}</text>`;
    }
    map.innerHTML = `${svg}</svg>`;
  }
  let dragged = null;
  function pointerAngle(e) {
    const box = map.firstElementChild.getBoundingClientRect();
    const k = 328 / box.width;
    return (Math.atan2((e.clientX - box.left) * k - CX, CY - (e.clientY - box.top) * k) * 180) / Math.PI;
  }
  function moveSpeaker(e) {
    const deg = Math.max(0, Math.min(90, dragged.side * pointerAngle(e)));
    const nearest = Array.from(dragged.select.options, (o) => o.value)
      .reduce((a, b) => (Math.abs(angleOf(b, dragged.side) - deg) < Math.abs(angleOf(a, dragged.side) - deg) ? b : a));
    setSelect(dragged.select, nearest);
  }
  map.addEventListener("pointerdown", (e) => {
    dragged = pointerAngle(e) < 0 ? speakers[0] : speakers[1];
    map.setPointerCapture(e.pointerId);
    moveSpeaker(e);
  });
  map.addEventListener("pointermove", (e) => { if (dragged) moveSpeaker(e); });
  for (const type of ["pointerup", "pointercancel"]) map.addEventListener(type, () => { dragged = null; });

  function sync() {
    syncRoom();
    drawMap();
    const option = spaceSelect.selectedOptions[0];
    const room = option ? parseRoom(option) : { name: "None", rt60: null };
    const [place, ...source] = room.name.split(", ");
    $("pickRoom").textContent = place;
    $("pickRoomInfo").textContent = [source.join(", "), room.rt60 !== null && `${room.rt60.toFixed(2)} s`].filter(Boolean).join(" · ");
    const listener = $("ashListenerSelect").selectedOptions[0];
    $("pickListener").textContent = $("ashListenerTypeSelect").value === "user_sofa"
      ? "Own .sofa file"
      : listener && listener.value ? listener.textContent.replace(/ \([^()]*\)$/, "") : "None";
    $("ashSofaMetaBox").hidden = $("ashSofaMetaBox").textContent.trim().startsWith("NPY Loaded");
    const [l, r] = speakers.map((s) => angleOf(s.select.value, s.side));
    $("pickAngle").textContent = l === r ? `±${l}°` : `−${l}° / +${r}°`;
  }

  // The toast reports the finished time; the bar only shows while generating.
  const stage = $("ashSynthStageText");
  new MutationObserver(() => {
    $("ashSynthProgressWrap").classList.toggle("is-done", stage.textContent.startsWith("Complete"));
  }).observe(stage, { childList: true, characterData: true, subtree: true });

  new MutationObserver(buildList).observe(spaceSelect, { childList: true });
  // Undo and restore set the selects without events, then update these labels.
  // Generations also write them, so redraw once per frame, after the BRIR.
  let queued = 0;
  const syncSoon = () => { queued ||= requestAnimationFrame(() => { queued = 0; sync(); }); };
  for (const id of ["ashRoomStatusPill", "ashListenerStatusPill", "ashSofaMetaBox"]) {
    new MutationObserver(syncSoon).observe($(id), { childList: true, characterData: true, subtree: true });
  }
  new MutationObserver(sync).observe($("ashListenerSelect"), { childList: true });
  new MutationObserver(sync).observe(panel, { attributes: true, attributeFilter: ["hidden"] });
  panel.addEventListener("change", sync);

  buildList();
  sync();
})();
