// main_component.jsx
// Frontend for 30 parallel games (rooms). Flat list of countries with Influence & Wealth.
// - Admin can edit points, toggle visibility, set PINs, add/remove countries, and Save.
// - Players log in by PIN and can transfer up to 5 points per action.
// - Viewer-specific privacy: hidden values are not streamed to other players.

import React, { useEffect, useMemo, useRef, useState } from "react";

// ====== Config ======
const BACKEND =
  typeof window !== "undefined"
    ? window.BACKEND ||
      `${window.location.protocol}//${window.location.hostname}:8080`
    : "http://localhost:8080";
const ONLINE = true;

// LocalStorage helpers keyed by room
const LS = {
  adminToken: (room) => `gp_adminToken_${room}`,
  playerToken: (room) => `gp_playerToken_${room}`,
  myCountryId: (room) => `gp_myCountryId_${room}`,
  role: (room) => `gp_role_${room}`,
};

// ====== Component ======
export default function App() {
  const [roomId, setRoomId] = useState(() => {
    const u = new URL(window.location.href);
    return u.searchParams.get("room") || "1"; // 1..30 (or any string)
  });
  const [title, setTitle] = useState("Global Perspectives");
  const [countries, setCountries] = useState([]); // [{id,name,wealth,influence,hideWealth,hideInfluence}]
  const [log, setLog] = useState([]);
  const [role, setRole] = useState(
    () => localStorage.getItem(LS.role(roomId)) || "observer"
  ); // 'observer'|'player'|'admin'
  const [myCountry, setMyCountry] = useState(null); // full object
  const sseRef = useRef(null);
  const [sseRev, setSseRev] = useState(0);
  function reconnectSSE() {
    setSseRev((n) => n + 1);
  }

  // ----- Tokens for this room -----
  const adminToken = useMemo(
    () => localStorage.getItem(LS.adminToken(roomId)) || "",
    [roomId]
  );
  const playerToken = useMemo(
    () => localStorage.getItem(LS.playerToken(roomId)) || "",
    [roomId]
  );

  useEffect(() => {
    localStorage.setItem(LS.role(roomId), role);
  }, [role, roomId]);

  // ====== Auth helpers ======
  async function adminLoginIfNeeded() {
    if (!ONLINE) return true;
    if (localStorage.getItem(LS.adminToken(roomId))) return true;

    const pw = window.prompt("Admin password?");
    if (!pw) return false;

    const res = await fetch(`${BACKEND}/api/rooms/${roomId}/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: pw }),
    });
    if (!res.ok) {
      window.alert("Admin login failed.");
      return false;
    }
    const data = await res.json();
    localStorage.setItem(LS.adminToken(roomId), data.token);
    reconnectSSE();
    return true;
  }

  async function playerEnsureAuth() {
    if (!ONLINE) return { tok: "", cid: "" };
    const tok = localStorage.getItem(LS.playerToken(roomId));
    const cid = localStorage.getItem(LS.myCountryId(roomId));
    if (tok && cid) return { tok, cid };

    const pin = window.prompt("Enter your country PIN");
    if (!pin) throw new Error("PIN required");
    const res = await fetch(`${BACKEND}/api/rooms/${roomId}/player/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin }),
    });
    if (!res.ok) throw new Error("Invalid PIN");
    const data = await res.json();
    localStorage.setItem(LS.playerToken(roomId), data.token);
    localStorage.setItem(LS.myCountryId(roomId), data.countryId);
    reconnectSSE();
    return { tok: data.token, cid: data.countryId };
  }

  // ====== Admin save ======
  async function adminHeaders() {
    const base = { "Content-Type": "application/json" };

    // If we already have a token, use it.
    const tok = localStorage.getItem(LS.adminToken(roomId));
    if (tok) return { ...base, "x-admin-token": tok };

    // Otherwise, prompt login now.
    const pw = window.prompt("Admin password?");
    if (!pw) throw new Error("Admin login required");

    const res = await fetch(`${BACKEND}/api/rooms/${roomId}/admin/login`, {
      method: "POST",
      headers: base,
      body: JSON.stringify({ password: pw }),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      throw new Error(`Admin login failed: ${res.status} ${t}`);
    }
    const data = await res.json();
    localStorage.setItem(LS.adminToken(roomId), data.token);

    // IMPORTANT: reconnect SSE as admin so you receive full (non-hidden) values
    reconnectSSE();

    return { ...base, "x-admin-token": data.token };
  }

  async function saveSetup(next = {}) {
    if (!ONLINE) return;

    const payload = {
      title: next.title ?? title,
      countries: (next.countries ?? countries).map(
        ({ id, name, wealth, influence, hideWealth, hideInfluence, pin }) => ({
          id,
          name,
          wealth: Number(wealth) || 0,
          influence: Number(influence) || 0,
          hideWealth: !!hideWealth,
          hideInfluence: !!hideInfluence,
          ...(pin ? { pin } : {}),
        })
      ),
      ...(next.adminPassword ? { adminPassword: next.adminPassword } : {}),
    };

    async function post(headers) {
      return fetch(`${BACKEND}/api/rooms/${roomId}/setup`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
    }

    // 1st attempt (using whatever token we have or prompting)
    let headers = await adminHeaders();
    let res = await post(headers);

    // If token is stale (server restarted), clear it, re-login, and retry once.
    if (res.status === 401) {
      localStorage.removeItem(LS.adminToken(roomId));
      headers = await adminHeaders(); // prompts for password, gets a fresh token
      res = await post(headers);
    }

    if (!res.ok) {
      const msg = await res.text().catch(() => "");
      window.alert(`Save failed: ${res.status} ${msg}`);
    }
  }

  async function transferWealth(fromId, toId, amount) {
    const { tok, cid } = await playerEnsureAuth();
    fromId = cid;

    amount = Math.floor(Number(amount) || 0);
    if (amount < 1 || amount > 5) {
      return window.alert("Wealth transfer must be 1–5 points.");
    }

    const res = await fetch(`${BACKEND}/api/rooms/${roomId}/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-country-token": tok },
      body: JSON.stringify({ type: "transferWealth", fromId, toId, amount }),
    });

    if (!res.ok) {
      window.alert(
        `Transfer failed: ${res.status} ${await res.text().catch(() => "")}`
      );
    }
  }

  async function transferInfluence(fromId, toId, amount) {
    const { tok, cid } = await playerEnsureAuth();
    fromId = cid;
    amount = Math.floor(Number(amount) || 0);
    if (amount < 1 || amount > 5)
      return window.alert("Influence transfer must be 1–5 points.");

    const res = await fetch(`${BACKEND}/api/rooms/${roomId}/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-country-token": tok },
      body: JSON.stringify({ type: "transferInfluence", fromId, toId, amount }),
    });
    if (!res.ok)
      window.alert(
        `Transfer failed: ${res.status} ${await res.text().catch(() => "")}`
      );
  }

  const hydrateFromState = React.useCallback(
    (st) => {
      setTitle(st.title || "Global Perspectives");
      setCountries(st.countries || []);
      const myId = localStorage.getItem(LS.myCountryId(roomId));
      setMyCountry((st.countries || []).find((c) => c.id === myId) || null);
      setLog(st.log || []);
    },
    [roomId]
  );
  // ====== SSE connection (viewer-filtered) ======
  useEffect(() => {
    // Close previous stream
    if (sseRef.current) {
      try {
        sseRef.current.close();
      } catch {}
      sseRef.current = null;
    }

    // Build URL with viewer token (EventSource can't send headers)
    const at = localStorage.getItem(LS.adminToken(roomId));
    const pt = localStorage.getItem(LS.playerToken(roomId));
    let sseURL = `${BACKEND}/sse/${roomId}`;
    if (role === "admin" && at)
      sseURL += `?adminToken=${encodeURIComponent(at)}`;
    else if (role === "player" && pt)
      sseURL += `?countryToken=${encodeURIComponent(pt)}`;

    const es = new EventSource(sseURL, { withCredentials: false });

    // Also fetch current state once (viewer-filtered)
    fetch(`${BACKEND}/api/rooms/${roomId}/state`, {
      headers: {
        ...(role === "admin" && at ? { "x-admin-token": at } : {}),
        ...(role === "player" && pt ? { "x-country-token": pt } : {}),
      },
    })
      .then((r) => r.json())
      .then((d) => {
        if (d?.state) hydrateFromState(d.state);
      })
      .catch(() => {});

    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "state") hydrateFromState(msg.state);
      } catch {}
    };
    es.onerror = () => {
      /* browser will retry */
    };

    sseRef.current = es;
    return () => {
      try {
        es.close();
      } catch {}
    };
    // Reopen when room, role, or the sseRev flag changes
  }, [roomId, role, sseRev, hydrateFromState]);

  // ====== Admin helpers ======
  function uidLocal() {
    return (
      Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
    );
  }

  function addCountry() {
    const name = window.prompt("Country name?");
    if (!name) return;
    const influence =
      Number(window.prompt("Starting INFLUENCE points?", "50")) || 0;
    const wealth = Number(window.prompt("Starting WEALTH points?", "50")) || 0;
    const pin = window.prompt("Team PIN (digits, e.g. 1234)?") || "";
    setCountries((cs) => {
      const next = [
        ...cs,
        {
          id: uidLocal(),
          name,
          influence,
          wealth,
          hideInfluence: false,
          hideWealth: false,
          ...(pin ? { pin } : {}),
        },
      ];
      saveSetup({ countries: next });
      return next;
    });
  }
  function removeCountry(id) {
    setCountries((cs) => {
      const next = cs.filter((c) => c.id !== id);
      saveSetup({ countries: next });
      return next;
    });
  }
  function updateCountry(id, patch) {
    setCountries((cs) => {
      const next = cs.map((c) => (c.id === id ? { ...c, ...patch } : c));
      saveSetup({ countries: next });
      return next;
    });
  }

  // ====== UI ======
  return (
    <div className="max-w-5xl mx-auto p-4 space-y-4">
      {/* Header */}
      <header className="flex flex-wrap items-center gap-3 justify-between">
        <div className="flex items-center gap-2">
          <h1 className="text-xl font-bold">{title}</h1>
          <span className="opacity-60">· Room</span>
          <select
            className="border rounded-xl px-2 py-1"
            value={roomId}
            onChange={(e) => {
              const r = e.target.value;
              const u = new URL(window.location.href);
              u.searchParams.set("room", r);
              window.history.replaceState(null, "", u.toString());
              setRoomId(r);
              setRole(localStorage.getItem(LS.role(r)) || "observer");
            }}
          >
            {Array.from({ length: 30 }, (_, i) => String(i + 1)).map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2">
          <select
            className="border rounded-xl px-2 py-1"
            value={role}
            onChange={async (e) => {
              const r = e.target.value;
              setRole(r);
              if (r === "admin") await adminLoginIfNeeded();
              if (r === "player") {
                try {
                  await playerEnsureAuth();
                } catch {}
              }
              // refresh state for the selected role
              const hdrs = {
                ...(r === "admin" && adminToken
                  ? { "x-admin-token": adminToken }
                  : {}),
                ...(r === "player" && playerToken
                  ? { "x-country-token": playerToken }
                  : {}),
              };
              reconnectSSE();
              const st = await fetch(`${BACKEND}/api/rooms/${roomId}/state`, {
                headers: hdrs,
              })
                .then((r) => r.json())
                .catch(() => null);
              if (st?.state) hydrateFromState(st.state);
            }}
          >
            <option value="observer">Observer</option>
            <option value="player">Player</option>
            <option value="admin">Admin</option>
          </select>

          {role === "admin" && (
            <button
              className="px-3 py-1 rounded-xl border"
              onClick={async () => {
                const ok = await adminLoginIfNeeded();
                if (ok) window.alert("Admin ready.");
              }}
            >
              Admin Login
            </button>
          )}
        </div>
      </header>

      {/* Board */}
      <section className="bg-white rounded-2xl border p-4 space-y-3">
        <h2 className="font-semibold">World Board</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left border-b">
                <th className="py-2">Country</th>
                <th>Influence</th>
                <th>Wealth</th>
              </tr>
            </thead>

            <tbody>
              {countries.map((c) => (
                <tr key={c.id} className="border-b last:border-0">
                  <td className="py-2">{c.name}</td>
                  <td className="font-semibold">
                    {c.influence ?? "— hidden —"}
                  </td>
                  <td className="font-semibold">{c.wealth ?? "— hidden —"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Player actions */}
      {role === "player" && myCountry && (
        <PlayerActions
          countries={countries}
          me={myCountry}
          onTransferWealth={transferWealth}
          onTransferInfluence={transferInfluence}
        />
      )}

      {/* Admin panel */}
      {role === "admin" && (
        <section className="bg-white rounded-2xl border p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold">Admin · Setup</h2>
            <div className="flex items-center gap-2">
              <button
                className="px-3 py-2 rounded-xl border"
                onClick={() => addCountry()}
              >
                Add Country
              </button>
              <button
                className="px-3 py-2 rounded-xl border"
                onClick={() => saveSetup({})}
              >
                Save to Server
              </button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              className="px-3 py-2 rounded-xl border"
              onClick={() => addCountry()}
            >
              Add Country
            </button>
            <button
              className="px-3 py-2 rounded-xl border"
              onClick={() => saveSetup({})}
            >
              Save to Server
            </button>

            {/* NEW: global hide/show */}
            <button
              className="px-3 py-2 rounded-xl border"
              onClick={() => {
                setCountries((cs) => {
                  const next = cs.map((c) => ({ ...c, hideInfluence: true }));
                  saveSetup({ countries: next });
                  return next;
                });
              }}
            >
              Hide ALL Influence
            </button>
            <button
              className="px-3 py-2 rounded-xl border"
              onClick={() => {
                setCountries((cs) => {
                  const next = cs.map((c) => ({ ...c, hideInfluence: false }));
                  saveSetup({ countries: next });
                  return next;
                });
              }}
            >
              Show ALL Influence
            </button>
            <button
              className="px-3 py-2 rounded-xl border"
              onClick={() => {
                setCountries((cs) => {
                  const next = cs.map((c) => ({ ...c, hideWealth: true }));
                  saveSetup({ countries: next });
                  return next;
                });
              }}
            >
              Hide ALL Wealth
            </button>
            <button
              className="px-3 py-2 rounded-xl border"
              onClick={() => {
                setCountries((cs) => {
                  const next = cs.map((c) => ({ ...c, hideWealth: false }));
                  saveSetup({ countries: next });
                  return next;
                });
              }}
            >
              Show ALL Wealth
            </button>
          </div>

          <div className="grid gap-2">
            <label className="text-sm">
              Title
              <input
                className="ml-2 border rounded-xl px-2 py-1"
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  saveSetup({ title: e.target.value });
                }}
              />
            </label>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left border-b">
                  <th className="py-2">Country</th>
                  <th>Influence</th>
                  <th>Wealth</th>
                  <th>Hide Influence</th>
                  <th>Hide Wealth</th>
                  <th>PIN</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {countries.map((c) => (
                  <tr key={c.id} className="border-b last:border-0">
                    <td className="py-2">
                      <input
                        className="border rounded-xl px-2 py-1 w-full"
                        value={c.name}
                        onChange={(e) =>
                          updateCountry(c.id, { name: e.target.value })
                        }
                      />
                    </td>
                    <td>
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          className="border rounded-xl px-2 py-1 w-24 text-right"
                          value={Number(c.influence ?? 0)}
                          onChange={(e) =>
                            updateCountry(c.id, {
                              influence: Number(e.target.value || 0),
                            })
                          }
                        />
                        <button
                          className="px-2 py-1 rounded-xl border text-xs"
                          onClick={() =>
                            updateCountry(c.id, {
                              influence: Number(c.influence || 0) + 1,
                            })
                          }
                        >
                          +1
                        </button>
                        <button
                          className="px-2 py-1 rounded-xl border text-xs"
                          onClick={() =>
                            updateCountry(c.id, {
                              influence: Math.max(
                                0,
                                Number(c.influence || 0) - 1
                              ),
                            })
                          }
                        >
                          -1
                        </button>
                      </div>
                    </td>
                    <td>
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          className="border rounded-xl px-2 py-1 w-24 text-right"
                          value={Number(c.wealth ?? 0)}
                          onChange={(e) =>
                            updateCountry(c.id, {
                              wealth: Number(e.target.value || 0),
                            })
                          }
                        />
                        <button
                          className="px-2 py-1 rounded-xl border text-xs"
                          onClick={() =>
                            updateCountry(c.id, {
                              wealth: Number(c.wealth || 0) + 1,
                            })
                          }
                        >
                          +1
                        </button>
                        <button
                          className="px-2 py-1 rounded-xl border text-xs"
                          onClick={() =>
                            updateCountry(c.id, {
                              wealth: Math.max(0, Number(c.wealth || 0) - 1),
                            })
                          }
                        >
                          -1
                        </button>
                      </div>
                    </td>
                    <td className="text-center">
                      <input
                        type="checkbox"
                        checked={!!c.hideInfluence}
                        onChange={(e) =>
                          updateCountry(c.id, {
                            hideInfluence: e.target.checked,
                          })
                        }
                      />
                    </td>
                    <td className="text-center">
                      <input
                        type="checkbox"
                        checked={!!c.hideWealth}
                        onChange={(e) =>
                          updateCountry(c.id, { hideWealth: e.target.checked })
                        }
                      />
                    </td>
                    <td>
                      <button
                        className="px-2 py-1 rounded-xl border text-xs"
                        onClick={() => {
                          const pin = window.prompt(`Set PIN for ${c.name}`);
                          if (pin == null) return;
                          updateCountry(c.id, { pin });
                        }}
                      >
                        Set PIN
                      </button>
                    </td>
                    <td className="text-right">
                      <button
                        className="text-red-600"
                        onClick={() => removeCountry(c.id)}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex items-center gap-2">
            <button
              className="px-3 py-2 rounded-xl border"
              onClick={async () => {
                const pw = window.prompt(
                  "Set/Reset admin password (leave blank to cancel)"
                );
                if (!pw) return;
                await saveSetup({ adminPassword: pw });
                window.alert("Admin password updated.");
              }}
            >
              Set Admin Password
            </button>
          </div>
        </section>
      )}

      {/* Activity log */}
      <section className="bg-white rounded-2xl border p-4 space-y-2">
        <h2 className="font-semibold">Recent Activity</h2>
        <ul className="space-y-1">
          {log.map((e) => {
            const from =
              countries.find((c) => c.id === e.fromId)?.name || "Unknown";
            const to =
              countries.find((c) => c.id === e.toId)?.name || "Unknown";
            return (
              <li key={e.id} className="text-sm">
                <span className="opacity-60">
                  {new Date(e.t).toLocaleTimeString()} –{" "}
                </span>
                {e.type === "transferWealth" ? (
                  <>
                    <strong>{from}</strong> sent <strong>{e.amount}</strong>{" "}
                    wealth to <strong>{to}</strong>
                  </>
                ) : e.type === "transferInfluence" ? (
                  <>
                    <strong>{from}</strong> sent <strong>{e.amount}</strong>{" "}
                    influence to <strong>{to}</strong>
                  </>
                ) : (
                  <>Event: {e.type}</>
                )}
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}

// ----- Player actions -----
function PlayerActions({
  countries,
  me,
  onTransferWealth,
  onTransferInfluence,
}) {
  const [mode, setMode] = useState("wealth"); // 'wealth' | 'influence'
  const [toId, setToId] = useState("");
  const [amount, setAmount] = useState("");
  const options = countries.filter((c) => c.id !== me.id);
  const available = mode === "wealth" ? me.wealth | 0 : me.influence | 0;

  return (
    <section className="bg-white rounded-2xl border p-4 space-y-3">
      <div className="text-sm">
        You are: <strong>{me.name}</strong>
      </div>

      <div className="flex gap-2 text-xs">
        <button
          className={`px-3 py-1 rounded-full border ${
            mode === "wealth" ? "font-semibold" : ""
          }`}
          onClick={() => setMode("wealth")}
        >
          Wealth
        </button>
        <button
          className={`px-3 py-1 rounded-full border ${
            mode === "influence" ? "font-semibold" : ""
          }`}
          onClick={() => setMode("influence")}
        >
          Influence
        </button>
      </div>

      <div className="text-xs opacity-80">
        Available {mode}: <strong>{available}</strong> (max 5 per transfer)
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <select
          className="border rounded-xl px-3 py-2"
          value={toId}
          onChange={(e) => setToId(e.target.value)}
        >
          <option value="">→ Choose target</option>
          {options.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <input
          type="number"
          className="border rounded-xl px-3 py-2"
          placeholder="Points (1–5)"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          min={1}
          max={5}
        />
        <button
          className="px-3 py-2 rounded-xl border"
          onClick={() => {
            if (!toId) return window.alert("Choose a target country.");
            const n = Math.floor(Number(amount) || 0);
            if (n < 1 || n > 5) return window.alert("Enter 1–5 points.");
            if (n > available) return window.alert("Not enough points.");
            (mode === "wealth" ? onTransferWealth : onTransferInfluence)(
              me.id,
              toId,
              n
            );
            setAmount("");
          }}
          disabled={!toId}
        >
          Transfer
        </button>
      </div>
    </section>
  );
}
