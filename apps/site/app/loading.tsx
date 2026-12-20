import { BrandMark } from "../../../packages/ui/src/components/Brand";

export default function Loading() {
  return (
    <div className="hero-viewport" aria-busy="true" aria-label="Loading">
      <header className="hero-topbar">
        <span className="hero-brand">
          <BrandMark size={19} decorative />
          <span>Salidium</span>
        </span>
      </header>

      <section className="hero-canvas">
        <div className="hero-stage">
          <div className="skel skel--stage" />
        </div>
        <footer className="hero-foot">
          <div className="skel-stack">
            <div className="skel skel--title" />
            <div className="skel skel--subtitle" />
          </div>
          <div className="hero-actions">
            <div className="skel skel--pill" />
            <div className="skel skel--pill" />
          </div>
        </footer>
      </section>
    </div>
  );
}
