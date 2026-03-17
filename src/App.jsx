import { useEffect, useMemo, useRef, useState } from 'react';

const API_URL = 'https://api.anthropic.com/v1/messages';
const TAB_LIST = ['Scout', 'Analyze', 'Team', 'Parlay', 'Tracker'];
const STORAGE_KEY = 'prop-intel-tracker';

function createStorageShim() {
  let cache = {};
  try {
    cache = JSON.parse(window.name || '{}');
  } catch {
    cache = {};
  }

  const persist = () => {
    window.name = JSON.stringify(cache);
  };

  return {
    getItem(key) {
      return Object.prototype.hasOwnProperty.call(cache, key) ? String(cache[key]) : null;
    },
    setItem(key, value) {
      cache[key] = String(value);
      persist();
    },
    removeItem(key) {
      delete cache[key];
      persist();
    }
  };
}

if (!window.storage) {
  window.storage = createStorageShim();
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function extractStat(game, propType) {
  if (!game || !propType) return null;
  const map = {
    points: ['points', 'pts'],
    rebounds: ['rebounds', 'reb'],
    assists: ['assists', 'ast'],
    '3pm': ['threesMade', 'fg3m', 'threePm'],
    pra: ['pra']
  };
  const keys = map[propType.toLowerCase()] || [propType.toLowerCase()];
  for (const key of keys) {
    if (typeof game[key] === 'number' && Number.isFinite(game[key])) return game[key];
  }
  if (propType.toLowerCase() === 'pra') {
    const p = game.points || game.pts || 0;
    const r = game.rebounds || game.reb || 0;
    const a = game.assists || game.ast || 0;
    return p + r + a;
  }
  return null;
}

export function calcStats(values) {
  const valid = values.filter((v) => Number.isFinite(v));
  if (!valid.length) return { mean: 0, stdDev: 0, sampleSize: 0, volatility: 100 };
  const mean = valid.reduce((sum, val) => sum + val, 0) / valid.length;
  const variance = valid.reduce((sum, val) => sum + (val - mean) ** 2, 0) / valid.length;
  const stdDev = Math.sqrt(variance);
  const volatility = mean === 0 ? 100 : clamp((stdDev / Math.max(Math.abs(mean), 0.01)) * 100, 0, 100);
  return { mean, stdDev, sampleSize: valid.length, volatility };
}

function erfApprox(z) {
  const t = 1 / (1 + 0.3275911 * Math.abs(z));
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const poly = (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t);
  const approx = 1 - poly * Math.exp(-z * z);
  return z >= 0 ? approx : -approx;
}

export function normalCDF(x, mean, stdDev) {
  if (![x, mean, stdDev].every(Number.isFinite)) return 0.5;
  if (stdDev === 0) return x < mean ? 0.99 : x > mean ? 0.01 : 0.5;
  const z = (x - mean) / (stdDev * Math.sqrt(2));
  return clamp((1 + erfApprox(z)) / 2, 0.01, 0.99);
}

export function computeModelProbability({ recentGames, propType, line, side }) {
  const values = recentGames.map((g) => extractStat(g, propType)).filter((v) => Number.isFinite(v));
  const { mean, stdDev, sampleSize, volatility } = calcStats(values);
  if (!Number.isFinite(line)) return { probability: 50, mean, stdDev, sampleSize, volatility };
  let overProb;
  if (stdDev === 0) {
    overProb = line < mean ? 99 : line > mean ? 1 : 50;
  } else {
    overProb = (1 - normalCDF(line, mean, stdDev)) * 100;
  }
  const probability = clamp(side === 'UNDER' ? 100 - overProb : overProb, 1, 99);
  if (!Number.isFinite(probability)) return { probability: 50, mean, stdDev, sampleSize, volatility };
  return { probability, mean, stdDev, sampleSize, volatility };
}

export function americanToImplied(odds) {
  if (!Number.isFinite(odds) || odds === 0) return 0.5;
  return odds > 0 ? 100 / (odds + 100) : Math.abs(odds) / (Math.abs(odds) + 100);
}

export function computeEV(probabilityPct, odds) {
  if (!Number.isFinite(probabilityPct) || !Number.isFinite(odds)) return 0;
  const p = clamp(probabilityPct, 1, 99) / 100;
  const payout = odds > 0 ? odds / 100 : 100 / Math.abs(odds);
  return p * payout - (1 - p);
}

function computeConfidenceBreakdown(sampleSize, volatility) {
  const sampleSizeScore = clamp((sampleSize / 10) * 100, 0, 100);
  const volatilityScore = clamp(volatility, 0, 100);
  const consistencyScore = clamp(100 - volatilityScore, 0, 100);
  return { sampleSizeScore, consistencyScore, volatilityScore };
}

function computeConfidenceScore(breakdown) {
  const { sampleSizeScore, consistencyScore, volatilityScore } = breakdown;
  return clamp((0.4 * sampleSizeScore) + (0.4 * consistencyScore) + (0.2 * (100 - volatilityScore)), 0, 100);
}

function applyVerdictAdjustment(verdict, confidenceScore, riskFlags = []) {
  let adjusted = verdict;
  if (verdict === 'STRONG' && confidenceScore < 50) adjusted = 'AVOID';
  else if (verdict === 'STRONG' && confidenceScore < 60) adjusted = 'LEAN';
  else if (verdict === 'LEAN' && confidenceScore < 45) adjusted = 'AVOID';

  if (adjusted !== verdict) {
    return { verdict: adjusted, riskFlags: [...riskFlags, 'Auto-downgraded: low confidence data'] };
  }
  return { verdict: adjusted, riskFlags };
}

export function safeParseJSON(input) {
  if (typeof input !== 'string') return null;
  const withoutMarkdown = input.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
  const firstBrace = withoutMarkdown.indexOf('{');
  const lastBrace = withoutMarkdown.lastIndexOf('}');
  const block = firstBrace >= 0 && lastBrace > firstBrace ? withoutMarkdown.slice(firstBrace, lastBrace + 1) : withoutMarkdown;
  const attempts = [input, withoutMarkdown, block];

  for (const attempt of attempts) {
    try {
      return JSON.parse(attempt);
    } catch {
      // Continue parse attempts.
    }
  }
  return null;
}

function normalizeArray(arr, max = 3) {
  if (!Array.isArray(arr)) return [];
  return arr.filter((x) => typeof x === 'string' && x.trim()).slice(0, max);
}

export function normalizeResult(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const required = ['prop', 'predictedSide', 'probability', 'verdict', 'edge', 'confidence', 'avgVsLine', 'keyFactors', 'riskFlags', 'summary', 'recommendedBet'];
  const missing = required.some((key) => !(key in raw));
  if (missing) return null;

  const probability = clamp(Number(raw.probability), 1, 99);
  if (!Number.isFinite(probability)) return null;

  return {
    prop: String(raw.prop),
    predictedSide: raw.predictedSide === 'UNDER' ? 'UNDER' : 'OVER',
    probability,
    verdict: ['STRONG', 'LEAN', 'AVOID'].includes(raw.verdict) ? raw.verdict : 'AVOID',
    edge: Number(raw.edge) || 0,
    confidence: Number(raw.confidence) || 0,
    avgVsLine: Number(raw.avgVsLine) || 0,
    keyFactors: normalizeArray(raw.keyFactors, 5),
    riskFlags: normalizeArray(raw.riskFlags, 5),
    summary: String(raw.summary || ''),
    recommendedBet: String(raw.recommendedBet || ''),
    whyItHits: normalizeArray(raw.whyItHits, 3),
    whyItFails: normalizeArray(raw.whyItFails, 3),
    confidenceBreakdown: raw.confidenceBreakdown && typeof raw.confidenceBreakdown === 'object'
      ? {
          sampleSizeScore: clamp(Number(raw.confidenceBreakdown.sampleSizeScore) || 0, 0, 100),
          consistencyScore: clamp(Number(raw.confidenceBreakdown.consistencyScore) || 0, 0, 100),
          volatilityScore: clamp(Number(raw.confidenceBreakdown.volatilityScore) || 0, 0, 100)
        }
      : { sampleSizeScore: 0, consistencyScore: 0, volatilityScore: 100 }
  };
}

async function callClaude(systemPrompt, userPrompt, useSearch = false) {
  const apiKey = window.prompt('Enter Anthropic API key (not stored):');
  if (!apiKey) {
    throw new Error('Missing API key.');
  }

  const payload = {
    model: 'claude-3-5-sonnet-20241022',
    max_tokens: 1200,
    system: systemPrompt,
    messages: [{ role: 'user', content: userPrompt }]
  };

  if (useSearch) {
    payload.metadata = { use_search: true };
  }

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    try {
      const response = await fetch(API_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      clearTimeout(timeout);

      if (!response.ok) {
        if (response.status === 429) throw new Error('Rate limited (429).');
        if (response.status === 529) throw new Error('Anthropic overloaded (529).');
        throw new Error(`Claude error (${response.status}).`);
      }

      const data = await response.json();
      const text = data?.content?.map((c) => c.text).join('\n') || '';
      return text;
    } catch (error) {
      clearTimeout(timeout);
      if (attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  throw new Error('Unknown Claude error.');
}

function basePrompt() {
  return `You are PROP INTEL. You are a bettor, not an analyst.\nHard rules:\n- No generic claims like strong form or good matchup.\n- Every factor must explain why it impacts the line TODAY.\n- Every claim must be grounded in last 5-10 games, measurable trend, or role/minutes changes.\nRespond only as JSON with required fields.`;
}

function sampleRecentGames(propType) {
  const pool = {
    points: [24, 31, 22, 28, 26, 20, 33, 27, 29, 25],
    rebounds: [8, 9, 11, 7, 10, 13, 6, 12, 8, 9],
    assists: [5, 7, 6, 8, 10, 4, 9, 6, 7, 5],
    pra: [37, 44, 40, 41, 39, 35, 47, 42, 43, 38]
  };
  const vals = pool[propType.toLowerCase()] || pool.points;
  return vals.map((v) => ({ [propType.toLowerCase()]: v, points: v, rebounds: Math.floor(v / 3), assists: Math.floor(v / 4) }));
}

function AnalysisCard({ result, onTrack }) {
  if (!result) return null;
  return (
    <div className="panel">
      <h3>{result.prop}</h3>
      <div className="grid two">
        <Stat label="Side" value={result.predictedSide} />
        <Stat label="Probability" value={`${result.probability.toFixed(1)}%`} mono />
        <Stat label="Verdict" value={result.verdict} />
        <Stat label="Edge" value={`${result.edge.toFixed(2)}%`} mono />
        <Stat label="Confidence" value={`${result.confidence.toFixed(1)}`} mono />
        <Stat label="Avg vs Line" value={result.avgVsLine.toFixed(2)} mono />
      </div>
      <p>{result.summary}</p>
      <ul>{result.keyFactors.map((f) => <li key={f}>{f}</li>)}</ul>
      <div className="grid two">
        <Bullet title="Why It Hits" items={result.whyItHits} />
        <Bullet title="Why It Fails" items={result.whyItFails} />
      </div>
      <button onClick={onTrack}>Track Bet</button>
    </div>
  );
}

function Bullet({ title, items }) {
  return (
    <div className="subpanel">
      <h4>{title}</h4>
      <ul>{items.map((item) => <li key={item}>{item}</li>)}</ul>
    </div>
  );
}

function Stat({ label, value, mono = false }) {
  return (
    <div className="stat">
      <span>{label}</span>
      <strong className={mono ? 'mono' : ''}>{value}</strong>
    </div>
  );
}

export function App() {
  const [tab, setTab] = useState('Scout');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [scoutRows, setScoutRows] = useState([]);
  const [analysis, setAnalysis] = useState(null);
  const [team, setTeam] = useState(null);
  const [legs, setLegs] = useState([]);
  const requestRef = useRef(0);

  const [tracker, setTracker] = useState(() => {
    const raw = window.storage.getItem(STORAGE_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  });

  useEffect(() => {
    window.storage.setItem(STORAGE_KEY, JSON.stringify(tracker));
  }, [tracker]);

  async function runAnalysis(form, useSearch = false, target = 'analysis') {
    setError('');
    setLoading(true);
    const reqId = Date.now();
    requestRef.current = reqId;

    try {
      const recentGames = sampleRecentGames(form.propType || 'points');
      const side = form.side || 'OVER';
      const line = Number(form.line);
      const model = computeModelProbability({ recentGames, propType: form.propType || 'points', line, side });
      const confidenceBreakdown = computeConfidenceBreakdown(model.sampleSize, model.volatility);
      const confidenceScore = computeConfidenceScore(confidenceBreakdown);
      const edge = (model.probability / 100 - americanToImplied(Number(form.odds) || -110)) * 100;

      const userPrompt = `Input: ${JSON.stringify(form)}\nModel probability: ${model.probability.toFixed(2)}\nConfidence score: ${confidenceScore.toFixed(1)}\nReturn strict JSON.`;
      const text = await callClaude(basePrompt(), userPrompt, useSearch);
      if (requestRef.current !== reqId) return;

      const parsed = safeParseJSON(text);
      const normalized = normalizeResult(parsed);
      if (!normalized) throw new Error('Invalid AI JSON response.');

      const adjusted = applyVerdictAdjustment(normalized.verdict, confidenceScore, normalized.riskFlags);
      const finalResult = {
        ...normalized,
        verdict: adjusted.verdict,
        riskFlags: adjusted.riskFlags,
        probability: model.probability,
        edge,
        confidence: confidenceScore,
        avgVsLine: model.mean - line,
        confidenceBreakdown,
        recommendedBet: `${side} ${form.player || form.market} ${form.propType || ''} ${line}`
      };

      if (target === 'analysis') setAnalysis(finalResult);
      else setTeam(finalResult);
    } catch (err) {
      setError(err.message || 'Unknown error.');
    } finally {
      setLoading(false);
    }
  }

  async function runScout() {
    setError('');
    setLoading(true);
    try {
      const prompt = 'Find today NBA props and output JSON: { picks:[{player,prop,line,odds,probability,verdict,edge,reason,confidenceScore}] }';
      const text = await callClaude(basePrompt(), prompt, true);
      const parsed = safeParseJSON(text);
      const picks = Array.isArray(parsed?.picks) ? parsed.picks : [];
      const cleaned = picks.map((p) => ({
        player: String(p.player || 'Unknown'),
        prop: String(p.prop || 'Prop'),
        probability: clamp(Number(p.probability) || 50, 1, 99),
        verdict: ['STRONG', 'LEAN', 'AVOID'].includes(p.verdict) ? p.verdict : 'AVOID',
        edge: Number(p.edge) || 0,
        reason: String(p.reason || 'No reason provided'),
        confidenceScore: clamp(Number(p.confidenceScore) || 0, 0, 100)
      }));

      const filtered = cleaned.filter((p) => p.probability >= 60 && p.confidenceScore >= 55 && p.verdict !== 'AVOID');
      setScoutRows((filtered.length ? filtered : cleaned).slice(0, 6));
    } catch (err) {
      setError(err.message || 'Scout failed.');
    } finally {
      setLoading(false);
    }
  }

  const parlay = useMemo(() => {
    if (!legs.length) return { probability: 0, penalty: 0 };
    const rawProb = legs.reduce((acc, leg) => acc * (clamp(leg.probability, 1, 99) / 100), 1);
    let penalty = 0;
    for (let i = 0; i < legs.length; i += 1) {
      for (let j = i + 1; j < legs.length; j += 1) {
        if (legs[i].player === legs[j].player) penalty += 0.25;
        if (legs[i].propType === legs[j].propType) penalty += 0.15;
        if (legs[i].game === legs[j].game) penalty += 0.1;
      }
    }
    penalty = clamp(penalty, 0, 0.5);
    return { probability: clamp(rawProb * (1 - penalty) * 100, 1, 99), penalty: penalty * 100 };
  }, [legs]);

  const metrics = useMemo(() => {
    const settled = tracker.filter((t) => t.result === 'WIN' || t.result === 'LOSS');
    const wins = settled.filter((t) => t.result === 'WIN').length;
    const staked = settled.reduce((sum, t) => sum + (Number(t.stake) || 0), 0);
    const pnl = settled.reduce((sum, t) => sum + (t.result === 'WIN' ? (Number(t.stake) || 0) : -(Number(t.stake) || 0)), 0);
    const by = (keyFn) => {
      const groups = {};
      settled.forEach((row) => {
        const key = keyFn(row);
        if (!groups[key]) groups[key] = { total: 0, wins: 0 };
        groups[key].total += 1;
        if (row.result === 'WIN') groups[key].wins += 1;
      });
      return Object.entries(groups).map(([key, stat]) => ({ key, total: stat.total, winRate: stat.total ? (stat.wins / stat.total) * 100 : 0 }));
    };

    return {
      winRate: settled.length ? (wins / settled.length) * 100 : 0,
      roi: staked ? (pnl / staked) * 100 : 0,
      pnl,
      byVerdict: by((r) => r.verdict || 'Unknown'),
      bySide: by((r) => r.side || 'Unknown'),
      byPropType: by((r) => r.propType || 'Unknown'),
      byConfidenceTier: by((r) => {
        if (r.confidenceScore >= 75) return 'High (75+)';
        if (r.confidenceScore >= 55) return 'Medium (55-74)';
        return 'Low (<55)';
      })
    };
  }, [tracker]);

  function addToTracker(result, type = 'prop') {
    const item = {
      id: `${Date.now()}`,
      type,
      propType: result.prop,
      side: result.predictedSide,
      probability: result.probability,
      verdict: result.verdict,
      confidenceScore: result.confidence,
      result: 'PENDING',
      stake: 1
    };
    setTracker((prev) => [item, ...prev]);
  }

  function updateTracker(id, patch) {
    setTracker((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  }

  return (
    <div className="app">
      <aside>
        {TAB_LIST.map((t) => (
          <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>{t[0]}</button>
        ))}
      </aside>
      <header><h1>PROP INTEL</h1><span>NBA Edge Engine</span></header>
      <main>
        <nav>{TAB_LIST.map((t) => <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>{t}</button>)}</nav>
        {error && <div className="error">{error}</div>}
        {loading && <div className="loading">Running analysis...</div>}

        {tab === 'Scout' && (
          <section>
            <button onClick={runScout}>Scan Today's Props</button>
            {scoutRows.length ? (
              <table>
                <thead><tr><th>Player/Prop</th><th>Probability</th><th>Verdict</th><th>Edge</th><th>Reason</th></tr></thead>
                <tbody>
                  {scoutRows.map((row, idx) => (
                    <tr key={`${row.player}-${idx}`}>
                      <td>{row.player} {row.prop}</td>
                      <td className="mono">{row.probability.toFixed(1)}%</td>
                      <td>{row.verdict}</td>
                      <td className="mono">{row.edge.toFixed(2)}%</td>
                      <td>{row.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <p>No picks yet. Run scout to load today's best edges.</p>}
          </section>
        )}

        {tab === 'Analyze' && (
          <section>
            <AnalyzeForm onSubmit={(form) => runAnalysis(form, false, 'analysis')} />
            <AnalysisCard result={analysis} onTrack={() => addToTracker(analysis, 'prop')} />
          </section>
        )}

        {tab === 'Team' && (
          <section>
            <TeamForm onSubmit={(form) => runAnalysis(form, false, 'team')} />
            <AnalysisCard result={team} onTrack={() => addToTracker(team, 'team')} />
          </section>
        )}

        {tab === 'Parlay' && (
          <section>
            <ParlayForm onAdd={(leg) => setLegs((prev) => prev.length >= 6 ? prev : [...prev, leg])} />
            <div className="panel">
              <h3>Current Legs ({legs.length}/6)</h3>
              <ul>{legs.map((l, idx) => <li key={`${l.player}-${idx}`}>{l.player} {l.propType} {l.side} ({l.probability}%)</li>)}</ul>
              <div className="grid two">
                <Stat label="Correlation penalty" value={`${parlay.penalty.toFixed(1)}%`} mono />
                <Stat label="Final probability" value={`${parlay.probability.toFixed(1)}%`} mono />
              </div>
            </div>
          </section>
        )}

        {tab === 'Tracker' && (
          <section>
            <div className="grid three">
              <Stat label="Win Rate" value={`${metrics.winRate.toFixed(1)}%`} mono />
              <Stat label="ROI" value={`${metrics.roi.toFixed(1)}%`} mono />
              <Stat label="Profit/Loss" value={`${metrics.pnl.toFixed(2)}u`} mono />
            </div>
            <div className="grid two">
              <BreakdownCard title="Verdict" rows={metrics.byVerdict} />
              <BreakdownCard title="Over / Under" rows={metrics.bySide} />
              <BreakdownCard title="Prop Type" rows={metrics.byPropType} />
              <BreakdownCard title="Confidence Tier" rows={metrics.byConfidenceTier} />
            </div>
            {tracker.length ? (
              <table>
                <thead><tr><th>Type</th><th>Prob</th><th>Verdict</th><th>Confidence</th><th>Stake</th><th>Result</th></tr></thead>
                <tbody>
                  {tracker.map((row) => (
                    <tr key={row.id}>
                      <td>{row.type}</td>
                      <td className="mono">{row.probability.toFixed(1)}%</td>
                      <td>{row.verdict}</td>
                      <td className="mono">{row.confidenceScore.toFixed(1)}</td>
                      <td><input value={row.stake} type="number" min="0" step="0.5" onChange={(e) => updateTracker(row.id, { stake: Number(e.target.value) })} /></td>
                      <td>
                        <select value={row.result} onChange={(e) => updateTracker(row.id, { result: e.target.value })}>
                          <option>PENDING</option><option>WIN</option><option>LOSS</option>
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <p>No tracked bets yet. Add bets from Analyze or Team.</p>}
          </section>
        )}
      </main>
    </div>
  );
}

function AnalyzeForm({ onSubmit }) {
  const [form, setForm] = useState({ player: '', opponent: '', propType: 'points', line: '', side: 'OVER', odds: -110 });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSubmit(form); }}>
      <h3>Player Prop Analyzer</h3>
      <div className="grid three">
        <Input label="Player" value={form.player} onChange={(player) => setForm({ ...form, player })} />
        <Input label="Opponent" value={form.opponent} onChange={(opponent) => setForm({ ...form, opponent })} />
        <Select label="Prop type" value={form.propType} onChange={(propType) => setForm({ ...form, propType })} options={['points', 'rebounds', 'assists', 'pra']} />
        <Input label="Line" value={form.line} type="number" onChange={(line) => setForm({ ...form, line })} />
        <Select label="Side" value={form.side} onChange={(side) => setForm({ ...form, side })} options={['OVER', 'UNDER']} />
        <Input label="Odds" value={form.odds} type="number" onChange={(odds) => setForm({ ...form, odds })} />
      </div>
      <button type="submit">Analyze Prop</button>
    </form>
  );
}

function TeamForm({ onSubmit }) {
  const [form, setForm] = useState({ market: '', opponent: '', propType: 'spread', line: '', side: 'OVER', odds: -110 });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSubmit(form); }}>
      <h3>Team Market Analyzer</h3>
      <div className="grid three">
        <Input label="Team" value={form.market} onChange={(market) => setForm({ ...form, market })} />
        <Input label="Opponent" value={form.opponent} onChange={(opponent) => setForm({ ...form, opponent })} />
        <Select label="Market" value={form.propType} onChange={(propType) => setForm({ ...form, propType })} options={['spread', 'totals', 'moneyline']} />
        <Input label="Line" value={form.line} type="number" onChange={(line) => setForm({ ...form, line })} />
        <Select label="Side" value={form.side} onChange={(side) => setForm({ ...form, side })} options={['OVER', 'UNDER']} />
        <Input label="Odds" value={form.odds} type="number" onChange={(odds) => setForm({ ...form, odds })} />
      </div>
      <button type="submit">Analyze Team Bet</button>
    </form>
  );
}

function ParlayForm({ onAdd }) {
  const [leg, setLeg] = useState({ player: '', game: '', propType: 'points', side: 'OVER', probability: 60 });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onAdd({ ...leg, probability: Number(leg.probability) }); }}>
      <h3>Add Parlay Leg</h3>
      <div className="grid three">
        <Input label="Player" value={leg.player} onChange={(player) => setLeg({ ...leg, player })} />
        <Input label="Game" value={leg.game} onChange={(game) => setLeg({ ...leg, game })} />
        <Select label="Stat" value={leg.propType} onChange={(propType) => setLeg({ ...leg, propType })} options={['points', 'rebounds', 'assists', 'pra']} />
        <Select label="Side" value={leg.side} onChange={(side) => setLeg({ ...leg, side })} options={['OVER', 'UNDER']} />
        <Input label="Probability" value={leg.probability} type="number" onChange={(probability) => setLeg({ ...leg, probability })} />
      </div>
      <button type="submit">Add Leg</button>
    </form>
  );
}

function Input({ label, value, onChange, type = 'text' }) {
  return <label>{label}<input type={type} value={value} onChange={(e) => onChange(e.target.value)} required /></label>;
}

function Select({ label, value, onChange, options }) {
  return <label>{label}<select value={value} onChange={(e) => onChange(e.target.value)}>{options.map((opt) => <option key={opt}>{opt}</option>)}</select></label>;
}

function BreakdownCard({ title, rows }) {
  return (
    <div className="subpanel">
      <h4>{title}</h4>
      {rows.length ? (
        <ul>{rows.map((row) => <li key={row.key}>{row.key}: {row.winRate.toFixed(1)}% ({row.total})</li>)}</ul>
      ) : <p>No settled bets yet.</p>}
    </div>
  );
}
