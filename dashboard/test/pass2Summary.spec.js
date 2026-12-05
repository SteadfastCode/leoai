import { describe, it, expect } from 'vitest'
import { pass2Line, pass2Stats } from '../src/lib/pass2Summary'

describe('pass2Summary', () => {
  it('says nothing when the backend sent no Pass 2 tally', () => {
    expect(pass2Line({ success: true })).toBe('')
    expect(pass2Line(undefined)).toBe('')
    expect(pass2Line(null)).toBe('')
    expect(pass2Stats({ success: true })).toBe(null)
  })

  it('says nothing when no page needed rendering', () => {
    expect(pass2Line({ puppeteer: { attempted: 0, rendered: 0, salvaged: 0, failed: 0 } })).toBe('')
  })

  it('reports a clean Pass 2', () => {
    expect(pass2Line({ puppeteer: { attempted: 12, rendered: 12, salvaged: 0, failed: 0 } }))
      .toBe('12 pages needed JS rendering — 12 rendered, none failed')
  })

  it('reports the 2026-11-14 shape: everything needed rendering, nothing rendered', () => {
    expect(pass2Line({ puppeteer: { attempted: 25, rendered: 0, salvaged: 0, failed: 25 } }))
      .toBe('25 pages needed JS rendering — 0 rendered, 25 could not be rendered and fell back to plain HTML')
  })

  it('names salvaged pages separately', () => {
    expect(pass2Line({ puppeteer: { attempted: 8, rendered: 7, salvaged: 3, failed: 1 } }))
      .toBe('8 pages needed JS rendering — 7 rendered (3 after a slow load), 1 could not be rendered and fell back to plain HTML')
  })

  it('singularises one page', () => {
    expect(pass2Line({ puppeteer: { attempted: 1, rendered: 1, salvaged: 0, failed: 0 } }))
      .toBe('1 page needed JS rendering — 1 rendered, none failed')
  })

  // Since LEO-150 the tally is also persisted on entity.lastScrape.puppeteer and
  // seeded into the same renderer, so a 03:00 refresh is readable after the fact
  // rather than only in a live feed nobody was watching. The stored shape always
  // carries all four counts (zeroed when no browser launched), so these two cases
  // are the contract between the backend's shapePuppeteer and this renderer.
  it('renders a stored run exactly as a live one', () => {
    const stored = {
      at: '2026-12-05T03:04:00.000Z',
      mode: 'rescrape',
      pagesChanged: 3,
      puppeteer: { attempted: 25, rendered: 0, salvaged: 0, failed: 25, failures: [] },
    }
    expect(pass2Line(stored))
      .toBe('25 pages needed JS rendering — 0 rendered, 25 could not be rendered and fell back to plain HTML')
  })

  it('says nothing for a stored run whose Pass 2 never fired', () => {
    const stored = { at: '2026-12-05T03:04:00.000Z', mode: 'rescrape', puppeteer: { attempted: 0, rendered: 0, salvaged: 0, failed: 0, failures: [] } }
    expect(pass2Line(stored)).toBe('')
    expect(pass2Stats(stored)).toBe(null)
  })

  // LEO-151 — a tally collected before the backend counted pre-navigation faults
  // as attempts reports failures with `attempted` still 0, and `attempted <= 0`
  // used to hide the row entirely. Runs stored that way are still in the
  // database, so `failed` floors `attempted` here.
  it('still reports a stored run whose failures were never counted as attempts', () => {
    const stored = {
      at: '2026-12-04T03:04:00.000Z',
      mode: 'rescrape',
      puppeteer: { attempted: 0, rendered: 0, salvaged: 0, failed: 25, failures: [] },
    }
    expect(pass2Line(stored))
      .toBe('25 pages needed JS rendering — 0 rendered, 25 could not be rendered and fell back to plain HTML')
    expect(pass2Stats(stored).attempted).toBe(25)
  })

  it('does not inflate attempted past what the backend reported', () => {
    // A page that rendered and then failed further down: the floor is `failed`,
    // not rendered + failed, so this stays one page rather than becoming two.
    const s = pass2Stats({ puppeteer: { attempted: 1, rendered: 1, salvaged: 0, failed: 1 } })
    expect(s.attempted).toBe(1)
  })

  it('tolerates junk counts and a missing failures array', () => {
    const s = pass2Stats({ puppeteer: { attempted: '4', rendered: null, failed: 'x' } })
    expect(s).toEqual({ attempted: 4, rendered: 0, salvaged: 0, failed: 0, failures: [] })
  })
})
