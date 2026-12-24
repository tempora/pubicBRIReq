/**
 * Room drawer: tabs, room list and speaker map. The list and the map are views
 * of the existing selects; they read them and set them with a change event.
 */
(function initRoomDrawer() {
  const $ = (id) => document.getElementById(id);
  const spaceSelect = $("ashSpaceSelect");
  const roomSearch = $("roomSearch");
  const roomList = $("roomList");
  const summary = $("roomSummary");
  const map = $("speakerMap");
  const speakers = [
    { select: $("ashFlAzimSelect"), side: -1, label: "L" },
    { select: $("ashFrAzimSelect"), side: 1, label: "R" }
  ];

  const tabs = Array.from(document.querySelectorAll("[data-room-tab]"));
  function showTab(name) {
    for (const tab of tabs) tab.setAttribute("aria-selected", String(tab.dataset.roomTab === name));
    for (const panel of document.querySelectorAll("[data-room-panel]")) panel.hidden = panel.dataset.roomPanel !== name;
  }
  for (const tab of tabs) tab.addEventListener("click", () => showTab(tab.dataset.roomTab));

  function setSelect(select, value) {
    if (select.value === value) return;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // --- Room list ---
  const parseRoom = (option) => {
    const m = option.textContent.match(/^(\S+) — (.*?)(?: \(RT60 ~([\d.]+)s\))?$/);
    return { id: option.value, name: m ? m[2] : option.textContent, rt60: m && m[3] ? parseFloat(m[3]) : null };
  };
  function buildList() {
    roomList.textContent = "";
    for (const option of spaceSelect.options) {
      const room = parseRoom(option);
      const row = document.createElement("button");
      row.type = "button";
      row.setAttribute("role", "option");
      row.dataset.room = room.id;
      row.title = room.id;
      const name = document.createElement("span");
      name.textContent = room.name;
      const time = document.createElement("span");
      time.textContent = room.rt60 === null ? "" : `${room.rt60.toFixed(2)} s`;
      row.append(name, time);
      // Bar length: RT60 on a square-root scale, full width at 4 s.
      row.style.setProperty("--rt", String(Math.min(1, Math.sqrt((room.rt60 || 0) / 4))));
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
  let shownRoom = null;
  function syncRoom() {
    for (const row of roomList.children) {
      const on = row.dataset.room === spaceSelect.value;
      row.setAttribute("aria-selected", String(on));
      if (on && shownRoom !== row && roomList.clientHeight) {
        shownRoom = row;
        roomList.scrollTop = row.offsetTop - roomList.clientHeight / 2;
      }
    }
  }
  roomSearch.addEventListener("input", filterList);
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

  // --- What Generate will use ---
  function sync() {
    syncRoom();
    drawMap();
    const option = spaceSelect.selectedOptions[0];
    const listener = $("ashListenerSelect").selectedOptions[0];
    const [l, r] = speakers.map((s) => angleOf(s.select.value, s.side));
    summary.textContent = [
      option && parseRoom(option).name,
      listener && listener.value && listener.textContent,
      l === r ? `±${l}°` : `−${l}° / +${r}°`
    ].filter(Boolean).join(" · ");
  }

  new MutationObserver(buildList).observe(spaceSelect, { childList: true });
  new MutationObserver(sync).observe($("ashListenerSelect"), { childList: true });
  // Undo and restore set the selects without events, then update these labels.
  for (const id of ["ashRoomStatusPill", "ashListenerStatusPill"]) {
    new MutationObserver(sync).observe($(id), { childList: true, characterData: true, subtree: true });
  }
  new MutationObserver(sync).observe(document.querySelector('.drawer-body > [data-drawer-panel="room"]'), { attributes: true, attributeFilter: ["hidden"] });
  document.querySelector('.drawer-body > [data-drawer-panel="room"]').addEventListener("change", sync);

  showTab("space");
  buildList();
  sync();
})();
