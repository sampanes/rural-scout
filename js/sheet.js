// The Google Sheet behind the app (an Apps Script web app): per-state notes (axolotl rules and a 2A
// ranking) to show as badges, and the favorites tab that saved listings are appended to.
export const SHEET_URL = "https://script.google.com/macros/s/AKfycby0-PiqADl27Q1cfwSMc1gq4s6yhgBtlPd-RlLXRn2XZWbUSoXMEnIn-zydqCfquaEYkA/exec";
export const SHEET_VIEW = "https://docs.google.com/spreadsheets/d/17Q6fRtu8BIQQBcECNwKZqrc1xL3uhK0-0o6mH8k_RHU/edit?usp=sharing";

const truthy = v => v === true || v === 1 || /^(true|yes|1)$/i.test(String(v || ""));

// {axolotl: {State: {ok, note}}, gun: {State: {rank, comment}}}, keyed by full state name. A tab that
// fails to load is just empty.
export async function loadStateNotes(fetchFn = fetch) {
  const get = async view => {
    try {
      const res = await fetchFn(`${SHEET_URL}?view=${view}`);
      const rows = await res.json();
      return Array.isArray(rows) ? rows : [];
    } catch (e) {
      return [];
    }
  };
  const [ax, gun] = await Promise.all([get("axolotls"), get("2a")]);
  return {
    axolotl: Object.fromEntries(ax.map(r => [r.State, { ok: truthy(r.G2G), note: r.Note || "" }])),
    gun: Object.fromEntries(gun.map(r => [r.State, { rank: parseInt(r.Rank, 10), comment: r.Comment || "" }])),
  };
}

// Append a row to the favorites tab. text/plain keeps the request simple (no CORS preflight).
export async function saveFavorite(row, fetchFn = fetch) {
  const res = await fetchFn(`${SHEET_URL}?view=favorites`, { method: "POST", headers: { "Content-Type": "text/plain" },
    body: JSON.stringify(row) });
  return res.json();
}
