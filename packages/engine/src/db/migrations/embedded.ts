/**
 * Embedded SQL migrations — bundled at compile time by Bun.
 * When the engine runs as a standalone binary, `import.meta.dir/sql` does not
 * exist on the host filesystem. These imports are resolved at build time and
 * embedded verbatim into the binary via Bun's `with { type: 'text' }` syntax.
 *
 * The runner sorts by filename, so the leading number is what orders them; see
 * the BASELINE SQUASH note at the top of 001_initial.sql for why the chain
 * starts where it does. `baseline/` holds the GA baseline, which replaces the
 * beta chain (see `parseBaseline` in index.ts); it is keyed by filename like
 * the rest. Adding a migration means dropping a .sql file into sql/ and
 * regenerating — there is no list to hand-edit.
 *
 * AUTO-GENERATED — do not edit by hand.
 * Regenerate with: bun scripts/gen-embedded-migrations.ts
 */

import m001 from './sql/001_initial.sql' with { type: 'text' };
import m002 from './sql/002_passkey.sql' with { type: 'text' };
import m003 from './sql/003_rls_parallel_safe.sql' with { type: 'text' };
import m004 from './sql/004_tenancy_hierarchy.sql' with { type: 'text' };
import m005 from './sql/005_rls_initplan_predicate.sql' with { type: 'text' };
import m006 from './sql/006_better_auth_account_issuer.sql' with { type: 'text' };
import m007 from './sql/007_ext_registry_tenant_unique.sql' with { type: 'text' };
import m008 from './sql/008_single_god.sql' with { type: 'text' };
import m009 from './sql/009_revisions_unwrap_double_encoded.sql' with { type: 'text' };
import m010 from './sql/010_unwrap_double_encoded_jsonb.sql' with { type: 'text' };
import m011 from './sql/011_unwrap_collections_fields_jsonb.sql' with { type: 'text' };
import m012 from './sql/012_prune_resurrected_role_grants.sql' with { type: 'text' };
import m013 from './sql/013_push_token_single_owner.sql' with { type: 'text' };
import m014 from './sql/014_push_token_unique_index.sql' with { type: 'text' };
import m015 from './sql/015_permission_view_means_read.sql' with { type: 'text' };
import m016 from './sql/016_default_tenant_unlimited.sql' with { type: 'text' };
import m017 from './sql/017_prune_deleted_user_grants.sql' with { type: 'text' };
import m018 from './sql/018_drop_tenant_plans_and_quota.sql' with { type: 'text' };
import m019 from './sql/019_seed_untuned_rate_limit_tiers.sql' with { type: 'text' };
import m020 from './sql/020_user_sign_in_block.sql' with { type: 'text' };
import m021 from './sql/021_media_files_api_key_owner.sql' with { type: 'text' };
import m022 from './sql/022_media_files_api_key_owner_index.sql' with { type: 'text' };
import m023 from './sql/023_media_tables_rls.sql' with { type: 'text' };
import m024 from './sql/024_revisions_import_logs_rls.sql' with { type: 'text' };
import m025 from './sql/025_revoke_orphaned_api_keys.sql' with { type: 'text' };
import m026 from './sql/026_dashboards_rls.sql' with { type: 'text' };
import m027 from './sql/027_flows_rls.sql' with { type: 'text' };
import m028 from './sql/028_webhooks_rls.sql' with { type: 'text' };
import m029 from './sql/029_environments_rls.sql' with { type: 'text' };
import m030 from './sql/030_policed_tables_tenant_created_index.sql' with { type: 'text' };
import m031 from './sql/031_media_shares_tenant_backfill.sql' with { type: 'text' };
import m032 from './sql/032_sync_tombstones.sql' with { type: 'text' };
import m033 from './sql/033_drop_column_role_mirror.sql' with { type: 'text' };
import m034 from './sql/034_drop_removed_member_tenant_grants.sql' with { type: 'text' };
import m035 from './sql/035_user_ban_source.sql' with { type: 'text' };
import m036 from './sql/036_record_comments_parent_index.sql' with { type: 'text' };
import m037 from './sql/037_backup_schedule_id.sql' with { type: 'text' };
import m038 from './sql/038_hash_invitation_tokens.sql' with { type: 'text' };
import m039 from './sql/039_unwrap_jsonb_string_scalars.sql' with { type: 'text' };
import m040 from './sql/040_audit_log_tenant.sql' with { type: 'text' };
import m041 from './sql/041_audit_log_tenant_index.sql' with { type: 'text' };
import m042 from './sql/042_junction_tenant_rls.sql' with { type: 'text' };
import m043 from './sql/043_environment_schema_optional.sql' with { type: 'text' };
import m047 from './sql/047_sync_tombstone_search_path.sql' with { type: 'text' };
import m048 from './sql/048_user_email_lower_unique.sql' with { type: 'text' };
import m049 from './sql/049_saved_queries_unwrap_every_tenant.sql' with { type: 'text' };
import m050 from './sql/050_scrub_logged_credentials.sql' with { type: 'text' };
import m051 from './sql/051_junction_tenant_default.sql' with { type: 'text' };
import m054 from './sql/054_instance_heartbeat.sql' with { type: 'text' };
import m055 from './sql/055_schema_migrations.sql' with { type: 'text' };
import m056 from './sql/056_api_key_own_limit.sql' with { type: 'text' };
import m057 from './sql/057_tenant_reach_function.sql' with { type: 'text' };
import m058 from './sql/058_collection_permissions.sql' with { type: 'text' };
import m059 from './sql/059_member_role_in_casbin.sql' with { type: 'text' };
import m060 from './sql/060_tenant_write_reach.sql' with { type: 'text' };
import m061 from './sql/061_edge_egress_column.sql' with { type: 'text' };
import m062 from './baseline/062_ga_baseline.sql' with { type: 'text' };
import m063 from './sql/063_invitations_tenant_not_null.sql' with { type: 'text' };
import m064 from './sql/064_drop_duplicate_indexes.sql' with { type: 'text' };
import m065 from './sql/065_identity_tables_rls.sql' with { type: 'text' };
import m066 from './sql/066_audit_log_own_node_writes.sql' with { type: 'text' };
import m067 from './sql/067_drop_redundant_indexes.sql' with { type: 'text' };
import m068 from './sql/068_preview_token_lookup_function.sql' with { type: 'text' };
import m069 from './sql/069_helper_search_path.sql' with { type: 'text' };
import m070 from './sql/070_extension_forward_credentials_approval.sql' with { type: 'text' };
import m071 from './sql/071_extension_forward_approvals.sql' with { type: 'text' };
import m072 from './sql/072_column_write_guard.sql' with { type: 'text' };
import m073 from './sql/073_sealed_columns.sql' with { type: 'text' };
import m074 from './sql/074_scrub_revision_password_hashes.sql' with { type: 'text' };
import m075 from './sql/075_masking_views.sql' with { type: 'text' };
import m076 from './sql/076_invitation_tenant_fk.sql' with { type: 'text' };
import m077 from './sql/077_revision_masking.sql' with { type: 'text' };
import m078 from './sql/078_drop_inherit_down.sql' with { type: 'text' };
import m079 from './sql/079_hash_media_share_tokens.sql' with { type: 'text' };
import m080 from './sql/080_casbin_triggers_definer.sql' with { type: 'text' };
import m081 from './sql/081_hash_preview_tokens.sql' with { type: 'text' };
import m082 from './sql/082_casbin_trigger_functions_execute.sql' with { type: 'text' };
import m083 from './sql/083_sync_tombstone_execute.sql' with { type: 'text' };
import m084 from './sql/084_scrub_stale_revision_password_hashes.sql' with { type: 'text' };
import m085 from './sql/085_collection_owned_status.sql' with { type: 'text' };
import m086 from './sql/086_default_grant_revocations.sql' with { type: 'text' };
import m087 from './sql/087_validation_rules_cel.sql' with { type: 'text' };
import m088 from './sql/088_flow_condition_step.sql' with { type: 'text' };
import m089 from './sql/089_user_email_lowercase.sql' with { type: 'text' };
import m090 from './sql/090_validation_rules_cel_down_guard.sql' with { type: 'text' };
import m091 from './sql/091_validation_rule_groups_instance_wide.sql' with { type: 'text' };
import m092 from './sql/092_validation_rules_per_tenant.sql' with { type: 'text' };
import m093 from './sql/093_validation_rules_select_policy.sql' with { type: 'text' };
import m094 from './sql/094_edge_execute_grant.sql' with { type: 'text' };
import m095 from './sql/095_column_rules_key_issuer.sql' with { type: 'text' };
import m096 from './sql/096_validation_rule_group_members.sql' with { type: 'text' };
import m097 from './sql/097_validation_test_case_orphans.sql' with { type: 'text' };
import m098 from './sql/098_validation_rule_instance_key.sql' with { type: 'text' };
import m099 from './sql/099_extension_statement_mark.sql' with { type: 'text' };
import m100 from './sql/100_extension_manifest_record.sql' with { type: 'text' };
import m101 from './sql/101_seed_ssr_rate_limit_tier.sql' with { type: 'text' };
import m102 from './sql/102_api_key_member_issued.sql' with { type: 'text' };
import m103 from './sql/103_collection_owner_extension.sql' with { type: 'text' };
import m104 from './sql/104_collection_declared_file.sql' with { type: 'text' };
import m105 from './sql/105_drop_seeded_business_object_rules.sql' with { type: 'text' };
import m106 from './sql/106_collection_written_by.sql' with { type: 'text' };
import m107 from './sql/107_seed_anon_read_rate_limit.sql' with { type: 'text' };
import m108 from './sql/108_location_native_point.sql' with { type: 'text' };
import m109 from './sql/109_drop_quality_engine_tables.sql' with { type: 'text' };
import m110 from './sql/110_retire_edge_functions_extension.sql' with { type: 'text' };
import m111 from './sql/111_adopt_validation_tables.sql' with { type: 'text' };
import m112 from './sql/112_validation_rule_forget_every_tenant.sql' with { type: 'text' };
import m113 from './sql/113_drop_ai_residue.sql' with { type: 'text' };
import m114 from './sql/114_retire_search_extension.sql' with { type: 'text' };
import m115 from './sql/115_media_files_user_rls.sql' with { type: 'text' };
import m116 from './sql/116_rules_need_their_object.sql' with { type: 'text' };
import m117 from './sql/117_flow_run_as_role.sql' with { type: 'text' };
import m118 from './sql/118_webhook_event_id.sql' with { type: 'text' };
import m119 from './sql/119_flow_run_event_id.sql' with { type: 'text' };
import m120 from './sql/120_identity_links.sql' with { type: 'text' };
import m121 from './sql/121_role_grants_marker.sql' with { type: 'text' };
import m122 from './sql/122_drop_ghost_ddl_leftovers.sql' with { type: 'text' };
import m123 from './sql/123_fail_closed_tenant_by_default.sql' with { type: 'text' };
import m124 from './sql/124_remove_flow_query_db.sql' with { type: 'text' };
import m125 from './sql/125_no_collection_rls_exemption.sql' with { type: 'text' };
import m126 from './sql/126_api_key_hash_version.sql' with { type: 'text' };
import m127 from './sql/127_one_god_serialized.sql' with { type: 'text' };
import m128 from './sql/128_audit_log_append_only.sql' with { type: 'text' };
import m129 from './sql/129_audit_log_hash_chain.sql' with { type: 'text' };
import m130 from './sql/130_audit_retention_cut.sql' with { type: 'text' };
import m131 from './sql/131_secret_check_enc_v2.sql' with { type: 'text' };
import m132 from './sql/132_rule_object_locked.sql' with { type: 'text' };
import m133 from './sql/133_identity_links_every_tenant.sql' with { type: 'text' };
import m134 from './sql/134_identity_links_write_own_node.sql' with { type: 'text' };
import m135 from './sql/135_audit_log_created_at_fixed.sql' with { type: 'text' };
import m136 from './sql/136_retire_worker_and_flow_reader_roles.sql' with { type: 'text' };
import m137 from './sql/137_sso_providers.sql' with { type: 'text' };
import m138 from './sql/138_user_ban_until.sql' with { type: 'text' };
import m139 from './sql/139_drop_extension_licence_settings.sql' with { type: 'text' };
import m140 from './sql/140_adopt_unmanaged_collections.sql' with { type: 'text' };
import m141 from './sql/141_collection_translations.sql' with { type: 'text' };
import m142 from './sql/142_collection_tree_reach.sql' with { type: 'text' };
import m143 from './sql/143_revision_actor_tenant.sql' with { type: 'text' };
import m144 from './sql/144_satellites_follow_row_backfill.sql' with { type: 'text' };
import m145 from './sql/145_owned_file_read_by_row_reader.sql' with { type: 'text' };
import m146 from './sql/146_tenant_write_scope.sql' with { type: 'text' };
import m147 from './sql/147_tenant_write_set.sql' with { type: 'text' };
import m148 from './sql/148_junction_unique_pair.sql' with { type: 'text' };
import m149 from './sql/149_tenant_shares.sql' with { type: 'text' };
import m150 from './sql/150_tenant_share_reach.sql' with { type: 'text' };
import m151 from './sql/151_owned_file_read_by_share.sql' with { type: 'text' };
import m152 from './sql/152_retire_extension_roles.sql' with { type: 'text' };
import m153 from './sql/153_uploads.sql' with { type: 'text' };
import m154 from './sql/154_session_expiry_setting.sql' with { type: 'text' };
import m155 from './sql/155_session_second_factor.sql' with { type: 'text' };
import m156 from './sql/156_virtual_sources.sql' with { type: 'text' };
import m157 from './sql/157_money_to_numeric.sql' with { type: 'text' };
import m158 from './sql/158_sync_tombstone_field_t.sql' with { type: 'text' };
import m159 from './sql/159_relations_no_m2a.sql' with { type: 'text' };
import m160 from './sql/160_flow_run_beat.sql' with { type: 'text' };
import m161 from './sql/161_session_second_factor_owed.sql' with { type: 'text' };
import m162 from './sql/162_flow_steps_that_write.sql' with { type: 'text' };
import m163 from './sql/163_account_language_and_browser.sql' with { type: 'text' };
import m164 from './sql/164_request_id.sql' with { type: 'text' };
import m165 from './sql/165_first_run.sql' with { type: 'text' };
import m166 from './sql/166_password_by_mail.sql' with { type: 'text' };
import m167 from './sql/167_write_in_fewer_trips.sql' with { type: 'text' };
import m168 from './sql/168_field_permits.sql' with { type: 'text' };
import m169 from './sql/169_open_file_permit.sql' with { type: 'text' };
import m170 from './sql/170_confirm_invited_addresses.sql' with { type: 'text' };
import m171 from './sql/171_push_token_owner.sql' with { type: 'text' };
import m172 from './sql/172_push_token_owner_valid.sql' with { type: 'text' };
import m173 from './sql/173_rule_owner_extension.sql' with { type: 'text' };
import m174 from './sql/174_unit_children.sql' with { type: 'text' };
import m175 from './sql/175_execute_rules_without_actions.sql' with { type: 'text' };
import m176 from './sql/176_audit_whole_trail.sql' with { type: 'text' };
import m177 from './sql/177_last_before_baseline.sql' with { type: 'text' };

/** Sorted map of filename → SQL content, embedded at compile time. */
export const EMBEDDED_MIGRATIONS: Record<string, string> = {
  '001_initial.sql': m001,
  '002_passkey.sql': m002,
  '003_rls_parallel_safe.sql': m003,
  '004_tenancy_hierarchy.sql': m004,
  '005_rls_initplan_predicate.sql': m005,
  '006_better_auth_account_issuer.sql': m006,
  '007_ext_registry_tenant_unique.sql': m007,
  '008_single_god.sql': m008,
  '009_revisions_unwrap_double_encoded.sql': m009,
  '010_unwrap_double_encoded_jsonb.sql': m010,
  '011_unwrap_collections_fields_jsonb.sql': m011,
  '012_prune_resurrected_role_grants.sql': m012,
  '013_push_token_single_owner.sql': m013,
  '014_push_token_unique_index.sql': m014,
  '015_permission_view_means_read.sql': m015,
  '016_default_tenant_unlimited.sql': m016,
  '017_prune_deleted_user_grants.sql': m017,
  '018_drop_tenant_plans_and_quota.sql': m018,
  '019_seed_untuned_rate_limit_tiers.sql': m019,
  '020_user_sign_in_block.sql': m020,
  '021_media_files_api_key_owner.sql': m021,
  '022_media_files_api_key_owner_index.sql': m022,
  '023_media_tables_rls.sql': m023,
  '024_revisions_import_logs_rls.sql': m024,
  '025_revoke_orphaned_api_keys.sql': m025,
  '026_dashboards_rls.sql': m026,
  '027_flows_rls.sql': m027,
  '028_webhooks_rls.sql': m028,
  '029_environments_rls.sql': m029,
  '030_policed_tables_tenant_created_index.sql': m030,
  '031_media_shares_tenant_backfill.sql': m031,
  '032_sync_tombstones.sql': m032,
  '033_drop_column_role_mirror.sql': m033,
  '034_drop_removed_member_tenant_grants.sql': m034,
  '035_user_ban_source.sql': m035,
  '036_record_comments_parent_index.sql': m036,
  '037_backup_schedule_id.sql': m037,
  '038_hash_invitation_tokens.sql': m038,
  '039_unwrap_jsonb_string_scalars.sql': m039,
  '040_audit_log_tenant.sql': m040,
  '041_audit_log_tenant_index.sql': m041,
  '042_junction_tenant_rls.sql': m042,
  '043_environment_schema_optional.sql': m043,
  '047_sync_tombstone_search_path.sql': m047,
  '048_user_email_lower_unique.sql': m048,
  '049_saved_queries_unwrap_every_tenant.sql': m049,
  '050_scrub_logged_credentials.sql': m050,
  '051_junction_tenant_default.sql': m051,
  '054_instance_heartbeat.sql': m054,
  '055_schema_migrations.sql': m055,
  '056_api_key_own_limit.sql': m056,
  '057_tenant_reach_function.sql': m057,
  '058_collection_permissions.sql': m058,
  '059_member_role_in_casbin.sql': m059,
  '060_tenant_write_reach.sql': m060,
  '061_edge_egress_column.sql': m061,
  '062_ga_baseline.sql': m062,
  '063_invitations_tenant_not_null.sql': m063,
  '064_drop_duplicate_indexes.sql': m064,
  '065_identity_tables_rls.sql': m065,
  '066_audit_log_own_node_writes.sql': m066,
  '067_drop_redundant_indexes.sql': m067,
  '068_preview_token_lookup_function.sql': m068,
  '069_helper_search_path.sql': m069,
  '070_extension_forward_credentials_approval.sql': m070,
  '071_extension_forward_approvals.sql': m071,
  '072_column_write_guard.sql': m072,
  '073_sealed_columns.sql': m073,
  '074_scrub_revision_password_hashes.sql': m074,
  '075_masking_views.sql': m075,
  '076_invitation_tenant_fk.sql': m076,
  '077_revision_masking.sql': m077,
  '078_drop_inherit_down.sql': m078,
  '079_hash_media_share_tokens.sql': m079,
  '080_casbin_triggers_definer.sql': m080,
  '081_hash_preview_tokens.sql': m081,
  '082_casbin_trigger_functions_execute.sql': m082,
  '083_sync_tombstone_execute.sql': m083,
  '084_scrub_stale_revision_password_hashes.sql': m084,
  '085_collection_owned_status.sql': m085,
  '086_default_grant_revocations.sql': m086,
  '087_validation_rules_cel.sql': m087,
  '088_flow_condition_step.sql': m088,
  '089_user_email_lowercase.sql': m089,
  '090_validation_rules_cel_down_guard.sql': m090,
  '091_validation_rule_groups_instance_wide.sql': m091,
  '092_validation_rules_per_tenant.sql': m092,
  '093_validation_rules_select_policy.sql': m093,
  '094_edge_execute_grant.sql': m094,
  '095_column_rules_key_issuer.sql': m095,
  '096_validation_rule_group_members.sql': m096,
  '097_validation_test_case_orphans.sql': m097,
  '098_validation_rule_instance_key.sql': m098,
  '099_extension_statement_mark.sql': m099,
  '100_extension_manifest_record.sql': m100,
  '101_seed_ssr_rate_limit_tier.sql': m101,
  '102_api_key_member_issued.sql': m102,
  '103_collection_owner_extension.sql': m103,
  '104_collection_declared_file.sql': m104,
  '105_drop_seeded_business_object_rules.sql': m105,
  '106_collection_written_by.sql': m106,
  '107_seed_anon_read_rate_limit.sql': m107,
  '108_location_native_point.sql': m108,
  '109_drop_quality_engine_tables.sql': m109,
  '110_retire_edge_functions_extension.sql': m110,
  '111_adopt_validation_tables.sql': m111,
  '112_validation_rule_forget_every_tenant.sql': m112,
  '113_drop_ai_residue.sql': m113,
  '114_retire_search_extension.sql': m114,
  '115_media_files_user_rls.sql': m115,
  '116_rules_need_their_object.sql': m116,
  '117_flow_run_as_role.sql': m117,
  '118_webhook_event_id.sql': m118,
  '119_flow_run_event_id.sql': m119,
  '120_identity_links.sql': m120,
  '121_role_grants_marker.sql': m121,
  '122_drop_ghost_ddl_leftovers.sql': m122,
  '123_fail_closed_tenant_by_default.sql': m123,
  '124_remove_flow_query_db.sql': m124,
  '125_no_collection_rls_exemption.sql': m125,
  '126_api_key_hash_version.sql': m126,
  '127_one_god_serialized.sql': m127,
  '128_audit_log_append_only.sql': m128,
  '129_audit_log_hash_chain.sql': m129,
  '130_audit_retention_cut.sql': m130,
  '131_secret_check_enc_v2.sql': m131,
  '132_rule_object_locked.sql': m132,
  '133_identity_links_every_tenant.sql': m133,
  '134_identity_links_write_own_node.sql': m134,
  '135_audit_log_created_at_fixed.sql': m135,
  '136_retire_worker_and_flow_reader_roles.sql': m136,
  '137_sso_providers.sql': m137,
  '138_user_ban_until.sql': m138,
  '139_drop_extension_licence_settings.sql': m139,
  '140_adopt_unmanaged_collections.sql': m140,
  '141_collection_translations.sql': m141,
  '142_collection_tree_reach.sql': m142,
  '143_revision_actor_tenant.sql': m143,
  '144_satellites_follow_row_backfill.sql': m144,
  '145_owned_file_read_by_row_reader.sql': m145,
  '146_tenant_write_scope.sql': m146,
  '147_tenant_write_set.sql': m147,
  '148_junction_unique_pair.sql': m148,
  '149_tenant_shares.sql': m149,
  '150_tenant_share_reach.sql': m150,
  '151_owned_file_read_by_share.sql': m151,
  '152_retire_extension_roles.sql': m152,
  '153_uploads.sql': m153,
  '154_session_expiry_setting.sql': m154,
  '155_session_second_factor.sql': m155,
  '156_virtual_sources.sql': m156,
  '157_money_to_numeric.sql': m157,
  '158_sync_tombstone_field_t.sql': m158,
  '159_relations_no_m2a.sql': m159,
  '160_flow_run_beat.sql': m160,
  '161_session_second_factor_owed.sql': m161,
  '162_flow_steps_that_write.sql': m162,
  '163_account_language_and_browser.sql': m163,
  '164_request_id.sql': m164,
  '165_first_run.sql': m165,
  '166_password_by_mail.sql': m166,
  '167_write_in_fewer_trips.sql': m167,
  '168_field_permits.sql': m168,
  '169_open_file_permit.sql': m169,
  '170_confirm_invited_addresses.sql': m170,
  '171_push_token_owner.sql': m171,
  '172_push_token_owner_valid.sql': m172,
  '173_rule_owner_extension.sql': m173,
  '174_unit_children.sql': m174,
  '175_execute_rules_without_actions.sql': m175,
  '176_audit_whole_trail.sql': m176,
  '177_last_before_baseline.sql': m177,
};
