import type { CatalogOperation } from "@joerndyherrn/hetzner-sdk";

/**
 * Human review layer on top of the generated catalog. Everything here is keyed by operationId,
 * so spec updates never overwrite it. Mutating operations that are not listed are treated as
 * destructive and flagged as unreviewed until someone classifies them.
 */
export type Risk = "read" | "write" | "destructive";

export interface Classification {
  risk: Risk;
  billable: boolean;
  reviewed: boolean;
}

const set = (ids: string) => new Set(ids.split(/\s+/).filter(Boolean));

/** POST/PUT operations that change state but are reversible and do not cause downtime. */
const WRITE = set(`
  create_certificate update_certificate retry_certificate
  create_firewall update_firewall apply_firewall_to_resources
  create_floating_ip update_floating_ip assign_floating_ip change_floating_ip_dns_ptr
  update_image
  create_load_balancer update_load_balancer add_load_balancer_service add_load_balancer_target
  attach_load_balancer_to_network change_load_balancer_algorithm change_load_balancer_dns_ptr
  change_load_balancer_type enable_load_balancer_public_interface update_load_balancer_service
  create_network update_network add_network_route add_network_subnet
  create_placement_group update_placement_group
  create_primary_ip update_primary_ip assign_primary_ip change_primary_ip_dns_ptr
  create_ssh_key update_ssh_key
  create_server update_server add_server_to_placement_group attach_server_iso
  attach_server_to_network change_server_alias_ips change_server_dns_ptr create_server_image
  detach_server_iso disable_server_rescue enable_server_backup enable_server_rescue poweron_server
  remove_server_from_placement_group request_server_console
  create_volume update_volume attach_volume resize_volume
  create_zone update_zone change_zone_primary_nameservers change_zone_ttl
  create_zone_rrset update_zone_rrset change_zone_rrset_ttl add_zone_rrset_records
  update_zone_rrset_records
  create_storage_box update_storage_box change_storage_box_type update_storage_box_access_settings
  enable_storage_box_snapshot_plan create_storage_box_snapshot update_storage_box_snapshot
  create_storage_box_subaccount update_storage_box_subaccount
  change_storage_box_subaccount_home_directory update_storage_box_subaccount_access_settings
  robot_activate_rescue robot_deactivate_rescue robot_wake_on_lan robot_set_rdns
  robot_create_ssh_key
`);

/** POST/PUT operations that delete data, cut traffic, cause downtime or weaken security. */
const DESTRUCTIVE = set(`
  remove_firewall_from_resources set_firewall_rules
  unassign_floating_ip unassign_primary_ip
  delete_load_balancer_service detach_load_balancer_from_network
  disable_load_balancer_public_interface remove_load_balancer_target
  change_network_ip_range delete_network_route delete_network_subnet
  change_server_type detach_server_from_network disable_server_backup poweroff_server
  reboot_server rebuild_server reset_server reset_server_password shutdown_server
  detach_volume
  import_zone_zonefile set_zone_rrset_records remove_zone_rrset_records
  reset_storage_box_password rollback_storage_box_snapshot disable_storage_box_snapshot_plan
  reset_storage_box_subaccount_password
  robot_reset_server robot_route_failover_ip robot_update_firewall
`);

/** Non-GET operations that only read. */
const READ_ONLY_POST = set("robot_query_traffic");

/** Operations that create or increase recurring costs. */
export const BILLABLE = set(`
  create_server change_server_type enable_server_backup create_server_image
  create_volume resize_volume create_primary_ip create_floating_ip
  create_load_balancer change_load_balancer_type create_storage_box change_storage_box_type
`);

const PROTECTION = /^change_.*_protection$/;

export function classify(op: CatalogOperation): Classification {
  const billable = BILLABLE.has(op.id);
  if (op.method === "GET" || READ_ONLY_POST.has(op.id)) {
    return { risk: "read", billable, reviewed: true };
  }
  if (op.method === "DELETE" || DESTRUCTIVE.has(op.id)) {
    return { risk: "destructive", billable, reviewed: true };
  }
  if (WRITE.has(op.id) || PROTECTION.test(op.id))
    return { risk: "write", billable, reviewed: true };
  return { risk: "destructive", billable, reviewed: false };
}

/** Argument-aware risk: switching a protection flag off is destructive. */
export function riskFor(op: CatalogOperation, args: Record<string, unknown>): Risk {
  if (PROTECTION.test(op.id) && Object.values(args).includes(false)) return "destructive";
  return classify(op).risk;
}

const TOOLSETS: [string, RegExp][] = [
  ["robot", /^robot_/],
  ["dns", /^Zone/],
  ["storage", /^(Volume|Storage Box)/],
  ["networking", /^(Network|Floating IP|Primary IP|Firewall|Load Balancer|Certificate)/],
  ["servers", /^(Server|Placement Group|ISO|Image)/],
];

/** Groups operations for the optional per-operation toolsets (HETZNER_MCP_TOOLSETS). */
export function toolsetOf(op: CatalogOperation): string {
  const subject = op.api === "robot" ? op.id : op.tag;
  return TOOLSETS.find(([, pattern]) => pattern.test(subject))?.[0] ?? "account";
}

export const ALL_TOOLSETS = ["servers", "networking", "storage", "dns", "robot", "account"];

/** Every curated id must still exist in the catalog (checked by tests after spec updates). */
export const curatedIds = (): string[] => [
  ...WRITE,
  ...DESTRUCTIVE,
  ...READ_ONLY_POST,
  ...BILLABLE,
];
