const REPO_URL = "https://github.com/markmdev/pageout";

export function Foot() {
  return (
    <p className="foot">
      <span>Sandbox · one isolated checkout-service and its Postgres · no production systems</span>
      <a href={REPO_URL} target="_blank" rel="noreferrer">
        Source on GitHub
      </a>
    </p>
  );
}
