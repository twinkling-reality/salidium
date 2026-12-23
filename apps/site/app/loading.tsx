import { PrimaryNav, SiteHead } from "./SiteHead";

export default function Loading() {
  return (
    <div className="hero-viewport" aria-busy="true" aria-label="Loading">
      <SiteHead>
        <PrimaryNav />
      </SiteHead>

      <section className="site-frame hero-canvas">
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
