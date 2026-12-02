export interface MaintainerApproval {
  readonly login: string;
  readonly association: string;
  readonly commitId: string;
}

export interface ApprovalPolicy {
  readonly headSha: string;
  readonly prAuthor?: string;
  readonly maintainers?: readonly string[];
  readonly permissions?: Readonly<Record<string, string>>;
}

export class ApprovalInputError extends Error {}

// MEMBER only says the reviewer is in the owning organization, which includes read-only members.
const TRUSTED_ASSOCIATIONS = new Set(["OWNER"]);
const TRUSTED_PERMISSIONS = new Set(["admin", "maintain", "write"]);
const UNTRUSTED_PERMISSIONS = new Set(["read", "triage", "none"]);
const STATE_CHANGES = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

interface Review {
  readonly login: string;
  readonly isBot: boolean;
  readonly state: string;
  readonly commitId: string;
  readonly association: string;
}

function readReview(value: unknown, index: number): Review {
  const v = value as Record<string, unknown> | null;
  const user = v?.user as Record<string, unknown> | null | undefined;
  const ok =
    typeof v === "object" &&
    v !== null &&
    typeof user?.login === "string" &&
    typeof v.state === "string" &&
    typeof v.author_association === "string" &&
    (typeof v.commit_id === "string" || v.commit_id === null);
  if (!ok) throw new ApprovalInputError(`review ${index} is malformed`);
  return {
    login: user.login as string,
    isBot: user.type === "Bot" || (user.login as string).endsWith("[bot]"),
    state: v.state as string,
    commitId: (v.commit_id as string | null) ?? "",
    association: v.author_association as string,
  };
}

function permissionOf(permissions: ApprovalPolicy["permissions"], ...logins: string[]): string {
  for (const login of logins) {
    if (permissions !== undefined && Object.hasOwn(permissions, login)) return String(permissions[login]).toLowerCase();
  }
  return "";
}

export function findMaintainerApproval(reviews: unknown, policy: ApprovalPolicy): MaintainerApproval | null {
  if (!Array.isArray(reviews)) throw new ApprovalInputError("reviews is not a JSON array");
  if (!/^[0-9a-f]{40}$/.test(policy.headSha)) throw new ApprovalInputError("head SHA is not a full commit id");
  const extra = new Set((policy.maintainers ?? []).map((m) => m.trim().toLowerCase()).filter((m) => m !== ""));
  const granted = new Set(
    Object.entries(policy.permissions ?? {})
      .filter(([, level]) => TRUSTED_PERMISSIONS.has(String(level).toLowerCase()))
      .map(([login]) => login.toLowerCase()),
  );
  const latest = new Map<string, Review>();
  for (const [index, raw] of reviews.entries()) {
    const review = readReview(raw, index);
    if (!STATE_CHANGES.has(review.state)) continue;
    latest.set(review.login.toLowerCase(), review);
  }
  const author = policy.prAuthor?.toLowerCase();
  let approval: MaintainerApproval | null = null;
  for (const [login, review] of latest) {
    const trusted =
      !review.isBot && login !== author && (TRUSTED_ASSOCIATIONS.has(review.association) || extra.has(login) || granted.has(login));
    const knownOutsider = UNTRUSTED_PERMISSIONS.has(permissionOf(policy.permissions, login, review.login));
    if (review.state === "CHANGES_REQUESTED" && !review.isBot && login !== author && (trusted || !knownOutsider)) return null;
    if (!trusted) continue;
    if (review.state === "APPROVED" && review.commitId === policy.headSha && approval === null) {
      approval = { login: review.login, association: review.association, commitId: review.commitId };
    }
  }
  return approval;
}
