import { useEffect, useMemo, useState } from 'react';
import { api, apiError } from '../lib/api.js';

// Branches are shown as columns on the board and in the printed call sheet.
// Small branches are combined into one column to save space — Civil and
// Electronics share a column since Civil has very few guests. Each group is
// always rendered (even when empty) so the layout stays stable.
const NO_BRANCH = 'No branch';
const COLUMN_GROUPS = [
  { label: 'Computer Science', branches: ['Computer Science'] },
  { label: 'Electrical', branches: ['Electrical'] },
  { label: 'Mechanical', branches: ['Mechanical'] },
  { label: 'Civil / Electronics', branches: ['Civil', 'Electronics'] },
];

// Bucket people into display columns following COLUMN_GROUPS order. Any branch
// not covered by a group gets its own column (alphabetical), and blanks fall
// into a "No branch" column last. In a combined column, people are ordered by
// branch then name so each branch's names stay together; single-branch columns
// are plain alphabetical. Returns [{ label, multi, people }].
function buildColumns(people) {
  const buckets = new Map();
  const ensure = (label, multi) => {
    if (!buckets.has(label)) buckets.set(label, { label, multi: Boolean(multi), people: [] });
    return buckets.get(label);
  };
  COLUMN_GROUPS.forEach((g) => ensure(g.label, g.branches.length > 1));
  const labelForBranch = (b) => {
    const g = COLUMN_GROUPS.find((grp) => grp.branches.includes(b));
    return g ? g.label : null;
  };

  const extras = new Set();
  for (const r of people) {
    const b = (r.branch || '').trim();
    if (!b) {
      ensure(NO_BRANCH).people.push(r);
      continue;
    }
    const lbl = labelForBranch(b);
    if (lbl) {
      ensure(lbl).people.push(r);
    } else {
      ensure(b).people.push(r);
      extras.add(b);
    }
  }

  const order = [
    ...COLUMN_GROUPS.map((g) => g.label),
    ...Array.from(extras).sort((a, b) => a.localeCompare(b)),
  ];
  if (buckets.has(NO_BRANCH)) order.push(NO_BRANCH);

  const byName = (a, b) => String(a.name).localeCompare(String(b.name));
  const byBranchThenName = (a, b) =>
    String(a.branch || '').localeCompare(String(b.branch || '')) || byName(a, b);

  return order.map((label) => {
    const bucket = buckets.get(label) || { label, multi: false, people: [] };
    const sorted = bucket.people.slice().sort(bucket.multi ? byBranchThenName : byName);
    return { label, multi: bucket.multi, people: sorted };
  });
}

// Memento (souvenir) distribution board. Shows CHECKED-IN guests grouped by
// branch, so an announcer can call names out one branch at a time and a
// volunteer taps each name as the memento is handed over. Only checked-in
// guests appear — nobody gets called before they're at the venue.
export default function MementoPage() {
  const [records, setRecords] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState({}); // { [userId]: true } while saving
  const [showGiven, setShowGiven] = useState(false); // reveal the "already given" lists
  const [toast, setToast] = useState(null); // { name }

  const load = () => {
    setLoading(true);
    api
      .get('/api/volunteer/responses')
      .then((r) => setRecords(r.data.records))
      .catch((err) => setError(apiError(err)))
      .finally(() => setLoading(false));
  };

  useEffect(load, []);

  // Keep the board fresh as more people check in, without a manual reload.
  useEffect(() => {
    const id = setInterval(() => {
      api
        .get('/api/volunteer/responses')
        .then((r) => setRecords(r.data.records))
        .catch(() => {});
    }, 30000);
    return () => clearInterval(id);
  }, []);

  // Only checked-in guests are candidates for a memento. Apply the search box
  // (name / roll) on top.
  const checkedIn = useMemo(() => {
    const q = query.trim().toLowerCase();
    return records.filter((r) => {
      if (!r.eventPass?.checkedIn) return false;
      if (!q) return true;
      return [r.name, r.rollNumber, r.phone]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
    });
  }, [records, query]);

  // Group checked-in guests into display columns (see COLUMN_GROUPS — Civil and
  // Electronics share one column). Within each column: given (collected),
  // absent (called, not present), and pending (still to call); people are
  // already ordered inside buildColumns.
  const columns = useMemo(() => {
    return buildColumns(checkedIn).map((col) => {
      const given = col.people.filter((p) => p.eventPass?.souvenir);
      const absent = col.people.filter(
        (p) => !p.eventPass?.souvenir && p.eventPass?.souvenirAbsent,
      );
      const pending = col.people.filter(
        (p) => !p.eventPass?.souvenir && !p.eventPass?.souvenirAbsent,
      );
      return { name: col.label, multi: col.multi, pending, absent, given, total: col.people.length };
    });
  }, [checkedIn]);

  // Overall progress across all checked-in guests.
  const totals = useMemo(() => {
    const total = checkedIn.length;
    const given = checkedIn.filter((r) => r.eventPass?.souvenir).length;
    const absent = checkedIn.filter(
      (r) => !r.eventPass?.souvenir && r.eventPass?.souvenirAbsent,
    ).length;
    return { total, given, absent, pending: total - given - absent };
  }, [checkedIn]);

  // Update a guest's memento state. `patch` is sent to the backend; we mirror
  // its "clearing" rules locally for the optimistic update (give clears absent,
  // absent clears given) so the board reshuffles instantly. Reverts on error.
  // `toastMsg` (optional) shows a confirmation banner.
  const updatePass = async (id, patch, toastMsg) => {
    setBusy((b) => ({ ...b, [id]: true }));
    setError('');
    const prevRecords = records;
    const optimistic = { ...patch };
    if (patch.souvenir === true) optimistic.souvenirAbsent = false;
    if (patch.souvenirAbsent === true) optimistic.souvenir = false;
    setRecords((prev) =>
      prev.map((r) => (r.id === id ? { ...r, eventPass: { ...r.eventPass, ...optimistic } } : r)),
    );
    try {
      const res = await api.patch(`/api/volunteer/users/${id}/eventpass`, patch);
      setRecords((prev) =>
        prev.map((r) =>
          r.id === id ? { ...r, eventPass: { ...r.eventPass, ...res.data.eventPass } } : r,
        ),
      );
      if (toastMsg) {
        const who = prevRecords.find((r) => r.id === id);
        setToast({ name: who?.name || 'Guest', msg: toastMsg });
        setTimeout(() => setToast(null), 2000);
      }
    } catch (err) {
      setRecords(prevRecords); // revert
      setError(apiError(err, 'Could not update memento status'));
    } finally {
      setBusy((b) => {
        const next = { ...b };
        delete next[id];
        return next;
      });
    }
  };

  // Build a printable call sheet: a wide grid with a number column + one column
  // per branch, each row holding the Nth name of every branch side by side.
  // Downloads as an .xls (HTML table) that opens straight in Excel for printing.
  // Uses PAID members grouped by branch (not check-in) so it can be printed
  // beforehand as a paper backup. Names alphabetical within each branch.
  const downloadCallSheet = () => {
    // Only paid members get a memento, so the backup sheet lists paid members.
    const paid = records.filter((r) => r.paymentStatus === 'paid');
    if (paid.length === 0) {
      setError('No paid members to export');
      return;
    }

    // Group paid members into the same display columns as the board (Civil and
    // Electronics combined into one column).
    const cols = buildColumns(paid);

    if (cols.every((c) => c.people.length === 0)) {
      setError('No members to export');
      return;
    }

    const esc = (v) =>
      String(v ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    const maxRows = Math.max(...cols.map((c) => c.people.length));
    const border = 'border:1px solid #999;padding:6px 10px;';

    const headCells = ['#', ...cols.map((c) => `${c.label} (${c.people.length})`)]
      .map(
        (h, i) =>
          `<th style="${border}background:#111;color:#fff;font-family:Arial;font-size:13px;text-align:${
            i === 0 ? 'center' : 'left'
          };">${esc(h)}</th>`,
      )
      .join('');

    const bodyRows = [];
    for (let i = 0; i < maxRows; i++) {
      const cells = [
        `<td style="${border}text-align:center;font-weight:bold;background:#f2f2f2;font-family:Arial;font-size:13px;">${
          i + 1
        }</td>`,
      ];
      for (const c of cols) {
        const p = c.people[i];
        // In a combined column, show the branch after the name so it's clear
        // who belongs to which branch when calling.
        const cell = p ? (c.multi && p.branch ? `${p.name} (${p.branch})` : p.name) : '';
        cells.push(
          `<td style="${border}font-family:Arial;font-size:13px;">${esc(cell)}</td>`,
        );
      }
      bodyRows.push(`<tr>${cells.join('')}</tr>`);
    }

    const title = `🎁 Memento Distribution — Call Sheet (paid members, by branch) · ${paid.length} total`;
    const html =
      `<html><head><meta charset="utf-8"></head><body>` +
      `<h2 style="font-family:Arial;">${esc(title)}</h2>` +
      `<table style="border-collapse:collapse;">` +
      `<thead><tr>${headCells}</tr></thead>` +
      `<tbody>${bodyRows.join('')}</tbody></table></body></html>`;

    const blob = new Blob([html], { type: 'application/vnd.ms-excel' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'memento-call-sheet.xls';
    a.click();
    URL.revokeObjectURL(url);
  };

  if (loading) {
    return <div className="grid min-h-[50vh] place-items-center text-slate-400">Loading…</div>;
  }

  return (
    <div className="space-y-4 pb-8">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-extrabold text-slate-900 md:text-3xl">🎁 Memento Distribution</h1>
          <p className="text-sm text-slate-500 md:text-base">
            Checked-in guests by branch — call names out one branch at a time, tap each as handed over.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={downloadCallSheet}
            title="Download a printable call sheet (XLS) of PAID members — numbered names, one column per branch"
            className="btn bg-white text-slate-700 ring-1 ring-slate-200 hover:bg-slate-50"
          >
            ⬇ Print list (XLS)
          </button>
          <button
            onClick={() => setShowGiven((s) => !s)}
            className={`btn text-sm ring-1 ${
              showGiven
                ? 'bg-slate-900 text-white ring-slate-900'
                : 'bg-white text-slate-700 ring-slate-200 hover:bg-slate-50'
            }`}
          >
            {showGiven ? '🙈 Hide given' : '👁 Show given'}
          </button>
          <button onClick={load} className="btn bg-white text-slate-700 ring-1 ring-slate-200 hover:bg-slate-50">
            ↻ Refresh
          </button>
        </div>
      </div>

      {/* Toast */}
      {toast && (
        <div className="fixed left-1/2 top-24 z-50 -translate-x-1/2 md:top-20">
          <div className="rounded-xl border border-purple-300 bg-purple-600 px-6 py-4 text-center shadow-2xl">
            <div className="text-lg font-bold text-white">
              <span className="font-extrabold">{toast.name}</span> — {toast.msg}
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</div>
      )}

      {/* Overall progress */}
      <div className="flex flex-wrap items-center gap-4 rounded-lg bg-slate-50 px-4 py-3 text-sm font-semibold text-slate-700">
        <span>
          🎁 Given: <span className="text-purple-600">{totals.given}</span>/{totals.total}
        </span>
        <span>
          ⏳ To call: <span className="text-amber-600">{totals.pending}</span>
        </span>
        <span>
          🚫 Not present: <span className="text-rose-600">{totals.absent}</span>
        </span>
        <span className="text-slate-400">(of checked-in guests)</span>
      </div>

      {/* Search */}
      <input
        type="text"
        placeholder="Search by name or roll number…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        className="w-full rounded-lg border border-slate-200 px-4 py-3 text-base focus:outline-none focus:ring-2 focus:ring-brand-500 md:text-sm"
      />

      {/* Branch columns */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {columns.map((col) => (
          <div key={col.name} className="card flex flex-col gap-2 p-3">
            {/* Branch header */}
            <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-2">
              <h2 className="text-sm font-extrabold text-slate-900">{col.name}</h2>
              <div className="flex shrink-0 items-center gap-1">
                {col.pending.length > 0 && (
                  <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-amber-700">
                    {col.pending.length} to call
                  </span>
                )}
                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-slate-600">
                  {col.given.length}/{col.total}
                </span>
              </div>
            </div>

            {col.total === 0 ? (
              <p className="py-4 text-center text-xs text-slate-400">No one checked in yet.</p>
            ) : (
              <>
                {/* Pending queue — the names to call out. Each row has a
                    "give" action and a "not present" action. */}
                {col.pending.length === 0 ? (
                  <p className="py-2 text-center text-xs font-semibold text-emerald-600">
                    ✓ No one left to call
                  </p>
                ) : (
                  <ul className="space-y-1.5">
                    {col.pending.map((p, i) => (
                      <li
                        key={p.id}
                        className="flex items-center gap-2 rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-slate-200"
                      >
                        {/* Call order within this branch (1, 2, 3…). */}
                        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-slate-900 text-xs font-bold tabular-nums text-white">
                          {i + 1}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-base font-bold leading-tight text-slate-900 break-words">
                            {p.name}
                          </span>
                          {col.multi && p.branch && (
                            <span className="mt-0.5 inline-block rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                              {p.branch}
                            </span>
                          )}
                          {p.rollNumber && (
                            <span className="block text-[11px] text-slate-400 break-words">{p.rollNumber}</span>
                          )}
                        </span>
                        {/* Not present — called but didn't come up. */}
                        <button
                          onClick={() => updatePass(p.id, { souvenirAbsent: true }, 'marked not present')}
                          disabled={busy[p.id]}
                          title="Not present — move out of the call queue"
                          className="shrink-0 self-stretch rounded-md px-3 py-2 text-lg ring-1 ring-slate-200 transition hover:bg-rose-50 hover:ring-rose-200 active:bg-rose-100 disabled:opacity-50"
                        >
                          🚫
                        </button>
                        {/* Handed over. */}
                        <button
                          onClick={() => updatePass(p.id, { souvenir: true }, 'got their memento 🎁')}
                          disabled={busy[p.id]}
                          title="Memento handed over"
                          className="shrink-0 self-stretch rounded-md bg-purple-600 px-3.5 py-2 text-lg text-white transition hover:bg-purple-700 active:bg-purple-800 disabled:opacity-50"
                        >
                          {busy[p.id] ? '⏳' : '🎁'}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}

                {/* Not-present list — called but absent. Always visible so you
                    can give it to them when they turn up, or send them back to
                    the queue to be called again. */}
                {col.absent.length > 0 && (
                  <div className="mt-1 border-t border-slate-100 pt-2">
                    <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-rose-500">
                      🚫 Not present ({col.absent.length})
                    </div>
                    <ul className="space-y-1">
                      {col.absent.map((p) => (
                        <li
                          key={p.id}
                          className="flex items-center gap-2 rounded-lg bg-rose-50 px-2.5 py-1.5 ring-1 ring-rose-100"
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-medium text-rose-800 break-words">{p.name}</span>
                            {col.multi && p.branch && (
                              <span className="text-[10px] font-semibold uppercase tracking-wide text-rose-400">
                                {p.branch}
                              </span>
                            )}
                          </span>
                          {/* Back to the call queue. */}
                          <button
                            onClick={() => updatePass(p.id, { souvenirAbsent: false })}
                            disabled={busy[p.id]}
                            title="Back to the call queue"
                            className="shrink-0 self-stretch rounded-md px-3 py-1.5 text-base ring-1 ring-rose-200 transition hover:bg-white active:bg-rose-100 disabled:opacity-50"
                          >
                            ↩
                          </button>
                          {/* They turned up — hand it over. */}
                          <button
                            onClick={() => updatePass(p.id, { souvenir: true }, 'got their memento 🎁')}
                            disabled={busy[p.id]}
                            title="They came — memento handed over"
                            className="shrink-0 self-stretch rounded-md bg-purple-600 px-3 py-1.5 text-base text-white transition hover:bg-purple-700 active:bg-purple-800 disabled:opacity-50"
                          >
                            {busy[p.id] ? '⏳' : '🎁'}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Already-given list (collapsed by default). */}
                {showGiven && col.given.length > 0 && (
                  <ul className="mt-1 space-y-1 border-t border-slate-100 pt-2">
                    {col.given.map((p) => (
                      <li key={p.id}>
                        <button
                          onClick={() => updatePass(p.id, { souvenir: false })}
                          disabled={busy[p.id]}
                          title="Tap to undo (mark not given)"
                          className="flex w-full items-center justify-between gap-2 rounded-lg bg-emerald-50 px-3 py-1.5 text-left ring-1 ring-emerald-100 transition hover:bg-emerald-100 disabled:opacity-50"
                        >
                          <span className="min-w-0 flex-1 text-sm font-medium text-emerald-800 line-through break-words">
                            {p.name}
                          </span>
                          <span className="shrink-0 text-sm">{busy[p.id] ? '⏳' : '✓'}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
