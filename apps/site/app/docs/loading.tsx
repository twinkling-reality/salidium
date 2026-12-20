export default function DocsLoading() {
  return (
    <div className="doc-content-layout" aria-busy="true" aria-label="Loading Documentation">
      <main className="doc-main" id="main" tabIndex={-1}>
        <header className="doc-lede">
          <div className="skel skel--doc-h1" />
          <div className="skel skel--doc-lede" />
        </header>

        <div className="skel-doc-body">
          <div className="skel skel--line" />
          <div className="skel skel--line skel--line-92" />
          <div className="skel skel--line skel--line-76" />
          <div className="skel skel--code" />
          <div className="skel skel--doc-h2" />
          <div className="skel skel--line" />
          <div className="skel skel--line skel--line-84" />
        </div>
      </main>
    </div>
  );
}
