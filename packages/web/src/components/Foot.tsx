const REPO_URL = "https://github.com/markmdev/pageout";

export function Foot() {
  return (
    <p className="foot">
      <span>Fixes run against a sandbox service, never production.</span>
      <a href={REPO_URL} target="_blank" rel="noreferrer">
        Source on GitHub
      </a>
    </p>
  );
}
