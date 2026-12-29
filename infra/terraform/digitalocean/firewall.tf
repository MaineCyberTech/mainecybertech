data "cloudflare_ip_ranges" "ipv4" {}
data "cloudflare_ip_ranges" "ipv6" {}

resource "digitalocean_firewall" "web" {
  name        = "mct-portal-${var.environment}-${digitalocean_droplet.portal.id}"
  droplet_ids = [digitalocean_droplet.portal.id]

  lifecycle {
    prevent_destroy = true

    precondition {
      condition     = var.environment != "dev" || length(var.wireguard_allowed_ips) > 0
      error_message = "wireguard_allowed_ips must be set for dev so the live WireGuard UDP/51900 rule is preserved."
    }
  }

  # SSH is restricted to admin_ip_ranges, which is REQUIRED (no default) so it
  # can never be silently fail-open. Mitigations in depth: (1) droplet SSH is
  # key-only (ssh_keys = [var.ssh_fingerprint] in droplet.tf, no password auth),
  # (2) UFW on the droplet is seeded from the same allowlist by cloud-init.yml
  # at first boot (INFRA-P3-008: create-time only — this cloud firewall is the
  # authoritative allowlist and updates on apply, but narrowing admin_ip_ranges
  # leaves the old host rules in place; refresh UFW with the procedure in
  # infra/terraform/README.md > SSH allowlist changes),
  # (3) production terraform applies are gated by prod-approval +
  # validate/e2e/migrations gates in terraform-do.yml so a malicious PR cannot
  # silently change firewall rules, (4) terraform-do.yml fails the apply when the
  # allowlist is still 0.0.0.0/0 or ::/0.
  inbound_rule {
    protocol         = "tcp"
    port_range       = "22"
    source_addresses = var.admin_ip_ranges
  }

  # WireGuard endpoint on UDP/51900. The live dev firewall has this rule from
  # the lab/home WAN; it was missing from the model and a plan would otherwise
  # remove it. Source ranges are explicit trusted CIDRs (never world-open);
  # an empty list omits the rule.
  dynamic "inbound_rule" {
    for_each = length(var.wireguard_allowed_ips) > 0 ? [1] : []
    content {
      protocol         = "udp"
      port_range       = "51900"
      source_addresses = var.wireguard_allowed_ips
    }
  }

  inbound_rule {
    protocol         = "tcp"
    port_range       = "80"
    source_addresses = data.cloudflare_ip_ranges.ipv4.ipv4_cidrs
  }

  inbound_rule {
    protocol         = "tcp"
    port_range       = "443"
    source_addresses = data.cloudflare_ip_ranges.ipv4.ipv4_cidrs
  }

  inbound_rule {
    protocol         = "tcp"
    port_range       = "80"
    source_addresses = data.cloudflare_ip_ranges.ipv6.ipv6_cidrs
  }

  inbound_rule {
    protocol         = "tcp"
    port_range       = "443"
    source_addresses = data.cloudflare_ip_ranges.ipv6.ipv6_cidrs
  }

  outbound_rule {
    protocol              = "tcp"
    port_range            = "1-65535"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }

  outbound_rule {
    protocol              = "udp"
    port_range            = "1-65535"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }
}