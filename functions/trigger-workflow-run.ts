import type { Request, Response } from "express";
import { GraphQLClient, gql } from "graphql-request";
import { executeSteps } from "./_lib/execute-steps";

const HASURA_URL = process.env.NHOST_GRAPHQL_URL!;
const ADMIN_SECRET = process.env.NHOST_ADMIN_SECRET!;

const adminClient = new GraphQLClient(HASURA_URL, {
  headers: { "x-hasura-admin-secret": ADMIN_SECRET },
});

export default async (req: Request, res: Response) => {
  const { input, session_variables } = req.body;
  const { workflow_id } = input;
  const callerId = session_variables["x-hasura-user-id"];

  // Step 1: re-verify role server-side — never trust the client's asserted role
  const { workflows_by_pk } = await adminClient.request(
    gql`
      query GetWorkflowOrg($id: uuid!) {
        workflows_by_pk(id: $id) {
          org_id
        }
      }
    `,
    { id: workflow_id },
  );

  if (!workflows_by_pk) {
    return res.status(400).json({ message: "Workflow not found" });
  }

  const { org_members } = await adminClient.request(
    gql`
      query CheckRole($orgId: uuid!, $userId: uuid!) {
        org_members(
          where: { org_id: { _eq: $orgId }, user_id: { _eq: $userId } }
        ) {
          role
        }
      }
    `,
    { orgId: workflows_by_pk.org_id, userId: callerId },
  );

  const role = org_members[0]?.role;
  if (!role || !["owner", "editor"].includes(role)) {
    return res
      .status(403)
      .json({ message: "Not authorized to trigger this workflow" });
  }

  // Step 2: quota check
  const { organizations_by_pk: org } = await adminClient.request(
    gql`
      query GetQuota($orgId: uuid!) {
        organizations_by_pk(id: $orgId) {
          quota_used
          quota_limit
        }
      }
    `,
    { orgId: workflows_by_pk.org_id },
  );

  if (org.quota_used >= org.quota_limit) {
    return res.status(429).json({ message: "Quota exhausted" });
  }

  // Step 3: create the run + one step_run per step, then execute
  const { insert_workflow_runs_one: run } = await adminClient.request(
    gql`
      mutation CreateRun($workflowId: uuid!, $orgId: uuid!) {
        insert_workflow_runs_one(
          object: {
            workflow_id: $workflowId
            org_id: $orgId
            status: "running"
          }
        ) {
          id
        }
      }
    `,
    { workflowId: workflow_id, orgId: workflows_by_pk.org_id },
  );

  const { workflow_steps } = await adminClient.request(
    gql`
      query GetSteps($workflowId: uuid!) {
        workflow_steps(where: { workflow_id: { _eq: $workflowId } }) {
          id
        }
      }
    `,
    { workflowId: workflow_id },
  );

  await adminClient.request(
    gql`
      mutation CreateStepRuns($objects: [step_runs_insert_input!]!) {
        insert_step_runs(objects: $objects) {
          affected_rows
        }
      }
    `,
    {
      objects: workflow_steps.map((s: any) => ({
        workflow_run_id: run.id,
        step_id: s.id,
        status: "pending",
      })),
    },
  );

  const result = await executeSteps(run.id, workflows_by_pk.org_id, 0);
  res.status(200).json({ workflow_run_id: run.id, status: result.status });
};
