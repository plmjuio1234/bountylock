import Link from "next/link";
import { Workspace } from "../../workspace";

export default function DevelopmentWorkspace() {
  return (
    <main className="page-shell">
      <header className="topbar">
        <Link className="wordmark" href="/" aria-label="BountyLock product workspace">
          BountyLock <span>DEVELOPMENT</span>
        </Link>
        <p>Diagnostics only</p>
      </header>

      <section aria-labelledby="page-title" className="intro">
        <div>
          <p className="eyebrow">DEVELOPMENT / LOCAL SERVICES</p>
          <h1 id="page-title">Build and verify locally.</h1>
          <p className="intro-copy">Database, local-chain, and injected-wallet diagnostics.</p>
        </div>
        <span className="local-tag">No public network</span>
      </section>

      <Workspace />

      <footer className="footer">
        <span>Development diagnostics</span>
        <span>127.0.0.1 · PostgreSQL · Anvil</span>
      </footer>
    </main>
  );
}
