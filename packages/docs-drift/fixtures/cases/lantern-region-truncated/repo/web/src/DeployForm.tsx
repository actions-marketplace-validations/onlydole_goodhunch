export function DeployForm() {
  return (
    <form className="deploy-form">
      <h2>New deployment</h2>
      <label htmlFor="target">Deployment target</label>
      <input id="target" className="input w-48" defaultValue="production-us-east-1" />
      <label htmlFor="branch">Branch</label>
      <input id="branch" className="input w-48" defaultValue="main" />
      <button className="btn-success">Deploy</button>
    </form>
  );
}
