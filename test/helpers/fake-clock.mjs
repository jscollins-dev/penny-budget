// Runs the whole suite as if today were another day: PENNY_FAKE_NOW=2027-01-01T18:00:00Z npm test
// The clock keeps ticking from that moment. Without the variable this file does nothing.
// It replaces the global Date, so tests that fake timers themselves (vi.useFakeTimers) still work
// and go back to this clock when they restore real timers.
const target = process.env.PENNY_FAKE_NOW;
if (target) {
  const RealDate = globalThis.Date;
  const start = RealDate.parse(target);
  if (Number.isNaN(start)) throw new Error(`PENNY_FAKE_NOW is not a date: ${target}`);
  const offset = start - RealDate.now();
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...args);
    }
    static now() {
      return RealDate.now() + offset;
    }
  }
  globalThis.Date = FakeDate;
}
