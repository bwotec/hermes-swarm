"""Byte-for-byte detail API response parity against base 7a57276."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.board import MemberDispatch, RunModelReport, SwarmBoard
from swarm_board.core.models import (
    COORDINATOR_NAME,
    MemberSpec,
    MessageDraft,
    ReadQuery,
    RunBinding,
    SwarmSpec,
)

T0 = 1_700_000_000

# Captured on unchanged base 7a5727683e7c01ca25a640e30a3896dac6f79592; never regenerate after the fix.
# Changed by hand since: a broadcast after the retirement of v-kill is not unread for it (3 to 2). And for
# w-acc, w-both and w-rej await v-1, whose one Run began before their latest [done].
EXPECTED_FULL_DETAIL_JSON: bytes = (
    b'{"id":"sw_000000000001","rev":59,"unchanged":false,"mode":"full","head_seq":31,"sw'
    b'arm":{"id":"sw_000000000001","title":"Issue 500 Parity Swarm","goal":"Verify exact by'
    b'te-for-byte detail parity","state":"active","lead_session_id":"lead-parity-500","lead_c'
    b'onversation_id":"conv-parity-500","surface":null,"profile":"default","head_seq":31,"r'
    b'ev":59,"created_at":1700000000,"updated_at":1700000245,"closed_at":null},"plan":{"threa'
    b'ds":[{"id":"th-core","title":"Core","tasks":[{"id":"t-acc","title":"Accepted wo'
    b'rk","owner":"w-acc"},{"id":"t-rej","title":"Rejected work","owner":"w-rej"},{"i'
    b'd":"t-both","title":"Mixed verdict","owner":"w-both"}]},{"id":"th-review","title'
    b'":"Review","tasks":[{"id":"t-wait","title":"Awaiting verdict","owner":"w-wait"},'
    b'{"id":"t-stop","title":"Stopped work","owner":"w-stop"}]}]},"overview":{"members"'
    b':[{"name":"coordinator","role":"coordinator","run_state":"running","status":"worki'
    b'ng","rule":"run_active","unread_mentions":0,"last_post_seq":31,"waiting_on":[],"last_'
    b'post_preview":"status heartbeat 6","run_open_since":null,"reason":null,"evidence_seq":nu'
    b'll,"next_actor":null,"state":"lead","state_reason":null,"verdict":null},{"name":"s-1'
    b'","role":"scout","run_state":"stopped","status":"done","rule":"latest_post_done"'
    b',"unread_mentions":2,"last_post_seq":20,"waiting_on":[],"last_post_preview":"[done]\\nAC'
    b'CEPT @w-wait","run_open_since":null,"reason":null,"evidence_seq":null,"next_actor":null,'
    b'"state":"done","state_reason":null,"verdict":{"kind":"none","seq":null,"by":[],"'
    b'pending":[]}},{"name":"v-1","role":"verifier","run_state":"stopped","status":"don'
    b'e","rule":"latest_post_done","unread_mentions":6,"last_post_seq":16,"waiting_on":[],"'
    b'last_post_preview":"[done]\\nREJECT @w-rej tests","run_open_since":null,"reason":null,"ev'
    b'idence_seq":null,"next_actor":null,"state":"done","state_reason":null,"verdict":{"kin'
    b'd":"none","seq":null,"by":[],"pending":[]}},{"name":"v-2","role":"verifier","ru'
    b'n_state":"stopped","status":"done","rule":"latest_post_done","unread_mentions":2,"l'
    b'ast_post_seq":11,"waiting_on":[],"last_post_preview":"[done]\\nACCEPT @w-acc","run_open_s'
    b'ince":null,"reason":null,"evidence_seq":null,"next_actor":null,"state":"done","state_'
    b'reason":null,"verdict":{"kind":"none","seq":null,"by":[],"pending":[]}},{"name":"'
    b'v-kill","role":"verifier","run_state":"killed","status":"done","rule":"member_kil'
    b'led","unread_mentions":2,"last_post_seq":null,"waiting_on":[],"last_post_preview":null,'
    b'"run_open_since":null,"reason":null,"evidence_seq":null,"next_actor":null,"state":"ret'
    b'ired","state_reason":null,"verdict":null},{"name":"w-acc","role":"worker","run_stat'
    b'e":"stopped","status":"done","rule":"latest_post_done","unread_mentions":2,"last_po'
    b'st_seq":9,"waiting_on":["v-1"],"last_post_preview":"[done] round 2 fixed","run_open_since":nu'
    b'll,"reason":null,"evidence_seq":null,"next_actor":null,"state":"awaiting_verdict","state_reaso'
    b'n":null,"verdict":{"kind":"none","seq":null,"by":["v-2"],"pending":["v-1"]}},'
    b'{"name":"w-both","role":"worker","run_state":"stopped","status":"done"'
    b',"rule":"latest_post_done","unread_mentions":4,"last_post_seq":12,"waiting_on":["v-1"],"la'
    b'st_post_preview":"[done] mixed candidate","run_open_since":null,"reason":null'
    b',"evidence_seq":null,"next_actor":null,"state":"awaiting_verdict","state_reason":'
    b'null,"verdict":{"kind":"none","seq":null,"by":["coordinator"],"pen'
    b'ding":["v-1"]}},{"name":"w-q","role":"worker","run_state":"stopped","status":"needs_at'
    b'tention","rule":"unanswered_question","unread_mentions":0,"last_post_seq":25,"waiting_o'
    b'n":["coordinator"],"last_post_preview":"Should we ship?","run_open_since":null,"reason'
    b'":"unanswered_question","evidence_seq":25,"next_actor":"coordinator","state":"waiting'
    b'","state_reason":null,"verdict":null},{"name":"w-q-ans","role":"worker","run_state'
    b'":"stopped","status":"idle","rule":"run_ended","unread_mentions":0,"last_post_seq"'
    b':23,"waiting_on":[],"last_post_preview":"Need sync?","run_open_since":null,"reason":nul'
    b'l,"evidence_seq":null,"next_actor":null,"state":"must_act","state_reason":"stopped_wit'
    b'hout_done","verdict":null},{"name":"w-read-rej","role":"worker","run_state":"stoppe'
    b'd","status":"done","rule":"latest_post_done","unread_mentions":1,"last_post_seq":17,'
    b'"waiting_on":[],"last_post_preview":"[done] ready","run_open_since":null,"reason":null,'
    b'"evidence_seq":null,"next_actor":null,"state":"must_act","state_reason":"rejected","'
    b'verdict":{"kind":"rejected","seq":18,"by":["coordinator"],"pending":[]}},{"name":'
    b'"w-rej","role":"worker","run_state":"stopped","status":"done","rule":'
    b'"latest_post_done","unread_mentions":4,"last_post_seq":15,"waiting_on":["v-1"],"last_post_pr'
    b'eview":"[done] api draft","run_open_since":null,"reason":null,"evidence_'
    b'seq":null,"next_actor":null,"state":"awaiting_verdict","state_reason":null,"ve'
    b'rdict":{"kind":"none","seq":null,"by":[],"pending":["v-1"]}},{"name":"w-stop",'
    b'"role":"worker","run_state":"stopped","status":"needs_attention","rule":"stopped_w'
    b'ith_unread_mentions","unread_mentions":2,"last_post_seq":21,"waiting_on":[],"last_post_pr'
    b'eview":"paused mid-way","run_open_since":null,"reason":"stopped_with_handoff","evidence'
    b'_seq":22,"next_actor":"coordinator","state":"must_act","state_reason":null,"verdict"'
    b':null},{"name":"w-wait","role":"worker","run_state":"stopped","status":"done","r'
    b'ule":"latest_post_done","unread_mentions":3,"last_post_seq":19,"waiting_on":["v-1"],"'
    b'last_post_preview":"[done] ui ready","run_open_since":null,"reason":null,"evidence_seq":'
    b'null,"next_actor":null,"state":"awaiting_verdict","state_reason":null,"verdict":{"kind'
    b'":"none","seq":null,"by":[],"pending":["v-1"]}}],"counts":{"done":9,"review":0,'
    b'"working":0,"needs_attention":2,"idle":1,"queued":0}},"stall":{"stalled":true,"reaso'
    b'n":"stopped_with_handoff","idle_seconds":605,"threshold_seconds":600,"last_activity_at":170'
    b'0000245,"evidence_seq":22,"next_actor":"coordinator","needs_you":true,"lead_turn_at":nu'
    b'll,"lead_told":false},"stall_episode":"f0ce128c0d50bd44","lead_ended":null,"thread_times'
    b'":{"th-core":{"start":1700000005,"end":1700000095,"reopened":false,"tasks":{"t-acc":{"sta'
    b'rt":1700000005,"end":1700000035,"reopened":true},"t-rej":{"start":1700000090,"end":170'
    b'0000095,"reopened":false},"t-both":{"start":1700000065,"end":1700000070,"reopened":false}'
    b'}},"th-review":{"start":1700000000,"end":null,"reopened":false,"tasks":{"t-wait":{"s'
    b'tart":1700000135,"end":1700000140,"reopened":false},"t-stop":{"start":1700000000,"end"'
    b':null,"reopened":false}}}},"verdicts":[{"seq":8,"by":"v-1","producer":"w-acc","kin'
    b'd":"rejected"},{"seq":11,"by":"v-2","producer":"w-acc","kind":"accepted"},{"seq'
    b'":13,"by":"v-1","producer":"w-acc","kind":"accepted"},{"seq":13,"by":"v-1","p'
    b'roducer":"w-both","kind":"accepted"},{"seq":13,"by":"v-1","producer":"w-both","'
    b'kind":"rejected"},{"seq":14,"by":"coordinator","producer":"w-both","kind":"accept'
    b'ed"},{"seq":16,"by":"v-1","producer":"w-rej","kind":"rejected"},{"seq":18,"by"'
    b':"coordinator","producer":"w-read-rej","kind":"rejected"}],"members":[{"swarm_id":'
    b'"sw_000000000001","name":"coordinator","role":"coordinator","option_hint":null,"work'
    b'space_policy":"inherit","owned_paths":[],"brief_seq":null,"run_state":"running","suba'
    b'gent_id":null,"child_session_id":null,"killed_at":null,"created_at":1700000000,"updated_a'
    b't":1700000000,"option":null,"dispatch_recorded":false,"dispatch_option":null},{"swarm_id'
    b'":"sw_000000000001","name":"s-1","role":"scout","option_hint":null,"workspace_polic'
    b'y":"inherit","owned_paths":[],"brief_seq":null,"run_state":"stopped","subagent_id":'
    b'"sa-s-1-1","child_session_id":"cs-s-1-1","killed_at":null,"created_at":1700000000,"upd'
    b'ated_at":1700000160,"option":null,"dispatch_recorded":false,"dispatch_option":null},{"swa'
    b'rm_id":"sw_000000000001","name":"v-1","role":"verifier","option_hint":null,"workspa'
    b'ce_policy":"inherit","owned_paths":[],"brief_seq":6,"run_state":"stopped","subagent_i'
    b'd":"sa-v-1-1","child_session_id":"cs-v-1-1","killed_at":null,"created_at":1700000000,'
    b'"updated_at":1700000110,"option":null,"dispatch_recorded":false,"dispatch_option":null},{'
    b'"swarm_id":"sw_000000000001","name":"v-2","role":"verifier","option_hint":null,"wo'
    b'rkspace_policy":"inherit","owned_paths":[],"brief_seq":null,"run_state":"stopped","su'
    b'bagent_id":"sa-v-2-1","child_session_id":"cs-v-2-1","killed_at":null,"created_at":1700'
    b'000000,"updated_at":1700000060,"option":null,"dispatch_recorded":false,"dispatch_option":'
    b'null},{"swarm_id":"sw_000000000001","name":"v-kill","role":"verifier","option_hint"'
    b':null,"workspace_policy":"inherit","owned_paths":[],"brief_seq":null,"run_state":"kill'
    b'ed","subagent_id":null,"child_session_id":null,"killed_at":1700000145,"created_at":17000'
    b'00000,"updated_at":1700000145,"option":null,"dispatch_recorded":false,"dispatch_option":n'
    b'ull},{"swarm_id":"sw_000000000001","name":"w-acc","role":"worker","option_hint":nul'
    b'l,"workspace_policy":"inherit","owned_paths":[],"brief_seq":1,"run_state":"stopped",'
    b'"subagent_id":"sa-w-acc-2","child_session_id":"cs-w-acc-2","killed_at":null,"created_a'
    b't":1700000000,"updated_at":1700000040,"option":null,"dispatch_recorded":false,"dispatch_o'
    b'ption":null},{"swarm_id":"sw_000000000001","name":"w-both","role":"worker","option_'
    b'hint":null,"workspace_policy":"inherit","owned_paths":[],"brief_seq":2,"run_state":"s'
    b'topped","subagent_id":"sa-w-both-1","child_session_id":"cs-w-both-1","killed_at":null,'
    b'"created_at":1700000000,"updated_at":1700000075,"option":null,"dispatch_recorded":false,'
    b'"dispatch_option":null},{"swarm_id":"sw_000000000001","name":"w-q","role":"worker",'
    b'"option_hint":null,"workspace_policy":"inherit","owned_paths":[],"brief_seq":null,"run'
    b'_state":"stopped","subagent_id":"sa-w-q-1","child_session_id":"cs-w-q-1","killed_at"'
    b':null,"created_at":1700000000,"updated_at":1700000215,"option":null,"dispatch_recorded":f'
    b'alse,"dispatch_option":null},{"swarm_id":"sw_000000000001","name":"w-q-ans","role":"'
    b'worker","option_hint":null,"workspace_policy":"inherit","owned_paths":[],"brief_seq":n'
    b'ull,"run_state":"stopped","subagent_id":"sa-w-q-ans-1","child_session_id":"cs-w-q-ans-'
    b'1","killed_at":null,"created_at":1700000000,"updated_at":1700000195,"option":null,"disp'
    b'atch_recorded":false,"dispatch_option":null},{"swarm_id":"sw_000000000001","name":"w-re'
    b'ad-rej","role":"worker","option_hint":null,"workspace_policy":"inherit","owned_paths'
    b'":[],"brief_seq":null,"run_state":"stopped","subagent_id":"sa-w-read-rej-1","child_se'
    b'ssion_id":"cs-w-read-rej-1","killed_at":null,"created_at":1700000000,"updated_at":170000'
    b'0125,"option":null,"dispatch_recorded":false,"dispatch_option":null},{"swarm_id":"sw_000'
    b'000000001","name":"w-rej","role":"worker","option_hint":null,"workspace_policy":"in'
    b'herit","owned_paths":[],"brief_seq":3,"run_state":"stopped","subagent_id":"sa-w-rej-1'
    b'","child_session_id":"cs-w-rej-1","killed_at":null,"created_at":1700000000,"updated_at'
    b'":1700000100,"option":null,"dispatch_recorded":false,"dispatch_option":null},{"swarm_id"'
    b':"sw_000000000001","name":"w-stop","role":"worker","option_hint":null,"workspace_pol'
    b'icy":"inherit","owned_paths":[],"brief_seq":4,"run_state":"stopped","subagent_id":"'
    b'sa-w-stop-1","child_session_id":"cs-w-stop-1","killed_at":null,"created_at":1700000000,'
    b'"updated_at":1700000175,"option":null,"dispatch_recorded":false,"dispatch_option":null},{'
    b'"swarm_id":"sw_000000000001","name":"w-wait","role":"worker","option_hint":null,"w'
    b'orkspace_policy":"inherit","owned_paths":[],"brief_seq":5,"run_state":"stopped","suba'
    b'gent_id":"sa-w-wait-1","child_session_id":"cs-w-wait-1","killed_at":null,"created_at":'
    b'1700000000,"updated_at":1700000145,"option":null,"dispatch_recorded":false,"dispatch_optio'
    b'n":null}],"runs":[{"id":1,"swarm_id":"sw_000000000001","member":"w-acc","subagent_i'
    b'd":"sa-w-acc-1","child_session_id":"cs-w-acc-1","delegation_id":"del-1","started_at"'
    b':1700000005,"ended_at":1700000015,"end_status":"completed","ended_with_unread":true,"sum'
    b'mary_redacted":null,"requested_option":null,"last_activity_at":null,"route_settled":false,'
    b'"model":"model-a","provider":"prov-a","reasoning_effort":null},{"id":2,"swarm_id":'
    b'"sw_000000000001","member":"v-1","subagent_id":"sa-v-1-1","child_session_id":"cs-v-1'
    b'-1","delegation_id":null,"started_at":1700000020,"ended_at":1700000110,"end_status":"co'
    b'mpleted","ended_with_unread":true,"summary_redacted":null,"requested_option":null,"last_a'
    b'ctivity_at":null,"route_settled":false,"model":null,"provider":null,"reasoning_effort":n'
    b'ull},{"id":3,"swarm_id":"sw_000000000001","member":"w-acc","subagent_id":"sa-w-acc-2'
    b'","child_session_id":"cs-w-acc-2","delegation_id":null,"started_at":1700000030,"ended_a'
    b't":1700000040,"end_status":"completed","ended_with_unread":false,"summary_redacted":null'
    b',"requested_option":null,"last_activity_at":null,"route_settled":false,"model":null,"pro'
    b'vider":null,"reasoning_effort":null},{"id":4,"swarm_id":"sw_000000000001","member":"v'
    b'-2","subagent_id":"sa-v-2-1","child_session_id":"cs-v-2-1","delegation_id":null,"star'
    b'ted_at":1700000045,"ended_at":1700000060,"end_status":"completed","ended_with_unread":tr'
    b'ue,"summary_redacted":null,"requested_option":null,"last_activity_at":null,"route_settled'
    b'":false,"model":null,"provider":null,"reasoning_effort":null},{"id":5,"swarm_id":"sw_'
    b'000000000001","member":"w-both","subagent_id":"sa-w-both-1","child_session_id":"cs-w-'
    b'both-1","delegation_id":null,"started_at":1700000065,"ended_at":1700000075,"end_status":'
    b'"completed","ended_with_unread":true,"summary_redacted":null,"requested_option":null,"la'
    b'st_activity_at":null,"route_settled":false,"model":null,"provider":null,"reasoning_effort'
    b'":null},{"id":6,"swarm_id":"sw_000000000001","member":"w-rej","subagent_id":"sa-w-r'
    b'ej-1","child_session_id":"cs-w-rej-1","delegation_id":null,"started_at":1700000090,"end'
    b'ed_at":1700000100,"end_status":"completed","ended_with_unread":true,"summary_redacted":n'
    b'ull,"requested_option":null,"last_activity_at":null,"route_settled":false,"model":null,"'
    b'provider":null,"reasoning_effort":null},{"id":7,"swarm_id":"sw_000000000001","member":'
    b'"w-read-rej","subagent_id":"sa-w-read-rej-1","child_session_id":"cs-w-read-rej-1","del'
    b'egation_id":null,"started_at":1700000115,"ended_at":1700000125,"end_status":"completed",'
    b'"ended_with_unread":true,"summary_redacted":null,"requested_option":null,"last_activity_at'
    b'":null,"route_settled":false,"model":null,"provider":null,"reasoning_effort":null},{"id'
    b'":8,"swarm_id":"sw_000000000001","member":"w-wait","subagent_id":"sa-w-wait-1","chi'
    b'ld_session_id":"cs-w-wait-1","delegation_id":null,"started_at":1700000135,"ended_at":170'
    b'0000145,"end_status":"completed","ended_with_unread":true,"summary_redacted":null,"reque'
    b'sted_option":null,"last_activity_at":null,"route_settled":false,"model":null,"provider":'
    b'null,"reasoning_effort":null},{"id":9,"swarm_id":"sw_000000000001","member":"s-1","s'
    b'ubagent_id":"sa-s-1-1","child_session_id":"cs-s-1-1","delegation_id":null,"started_at"'
    b':1700000150,"ended_at":1700000160,"end_status":"completed","ended_with_unread":true,"sum'
    b'mary_redacted":null,"requested_option":null,"last_activity_at":null,"route_settled":false,'
    b'"model":null,"provider":null,"reasoning_effort":null},{"id":10,"swarm_id":"sw_00000000'
    b'0001","member":"w-stop","subagent_id":"sa-w-stop-1","child_session_id":"cs-w-stop-1"'
    b',"delegation_id":null,"started_at":1700000165,"ended_at":1700000175,"end_status":"comple'
    b'ted","ended_with_unread":false,"summary_redacted":null,"requested_option":null,"last_acti'
    b'vity_at":null,"route_settled":false,"model":null,"provider":null,"reasoning_effort":null'
    b'},{"id":11,"swarm_id":"sw_000000000001","member":"w-q-ans","subagent_id":"sa-w-q-ans'
    b'-1","child_session_id":"cs-w-q-ans-1","delegation_id":null,"started_at":1700000185,"end'
    b'ed_at":1700000195,"end_status":"completed","ended_with_unread":false,"summary_redacted":'
    b'null,"requested_option":null,"last_activity_at":null,"route_settled":false,"model":null,'
    b'"provider":null,"reasoning_effort":null},{"id":12,"swarm_id":"sw_000000000001","member'
    b'":"w-q","subagent_id":"sa-w-q-1","child_session_id":"cs-w-q-1","delegation_id":null,'
    b'"started_at":1700000205,"ended_at":1700000215,"end_status":"completed","ended_with_unrea'
    b'd":false,"summary_redacted":null,"requested_option":null,"last_activity_at":null,"route_s'
    b'ettled":false,"model":null,"provider":null,"reasoning_effort":null}],"messages":[{"swar'
    b'm_id":"sw_000000000001","seq":24,"author":"coordinator","kind":"post","text":"@al'
    b'l sync update","mentions":[],"mention_all":true,"refs":[],"created_at":1700000200},{"sw'
    b'arm_id":"sw_000000000001","seq":25,"author":"w-q","kind":"post","text":"Should we'
    b' ship?","mentions":[],"mention_all":false,"refs":[],"created_at":1700000210},{"swarm_id'
    b'":"sw_000000000001","seq":26,"author":"coordinator","kind":"post","text":"status '
    b'heartbeat 1","mentions":[],"mention_all":false,"refs":[],"created_at":1700000220},{"swa'
    b'rm_id":"sw_000000000001","seq":27,"author":"coordinator","kind":"post","text":"st'
    b'atus heartbeat 2","mentions":[],"mention_all":false,"refs":[],"created_at":1700000225},{'
    b'"swarm_id":"sw_000000000001","seq":28,"author":"coordinator","kind":"post","text"'
    b':"status heartbeat 3","mentions":[],"mention_all":false,"refs":[],"created_at":17000002'
    b'30},{"swarm_id":"sw_000000000001","seq":29,"author":"coordinator","kind":"post","t'
    b'ext":"status heartbeat 4","mentions":[],"mention_all":false,"refs":[],"created_at":170'
    b'0000235},{"swarm_id":"sw_000000000001","seq":30,"author":"coordinator","kind":"post'
    b'","text":"status heartbeat 5","mentions":[],"mention_all":false,"refs":[],"created_at'
    b'":1700000240},{"swarm_id":"sw_000000000001","seq":31,"author":"coordinator","kind":'
    b'"post","text":"status heartbeat 6","mentions":[],"mention_all":false,"refs":[],"crea'
    b'ted_at":1700000245}],"has_more":true}'
)

EXPECTED_DELTA_DETAIL_JSON: bytes = (
    b'{"id":"sw_000000000001","rev":59,"unchanged":false,"mode":"delta","head_seq":31,"s'
    b'warm":{"id":"sw_000000000001","title":"Issue 500 Parity Swarm","goal":"Verify exact b'
    b'yte-for-byte detail parity","state":"active","lead_session_id":"lead-parity-500","lead_'
    b'conversation_id":"conv-parity-500","surface":null,"profile":"default","head_seq":31,"'
    b'rev":59,"created_at":1700000000,"updated_at":1700000245,"closed_at":null},"plan":{"thre'
    b'ads":[{"id":"th-core","title":"Core","tasks":[{"id":"t-acc","title":"Accepted w'
    b'ork","owner":"w-acc"},{"id":"t-rej","title":"Rejected work","owner":"w-rej"},{"'
    b'id":"t-both","title":"Mixed verdict","owner":"w-both"}]},{"id":"th-review","title'
    b'":"Review","tasks":[{"id":"t-wait","title":"Awaiting verdict","owner":"w-wait"},'
    b'{"id":"t-stop","title":"Stopped work","owner":"w-stop"}]}]},"overview":{"members"'
    b':[{"name":"coordinator","role":"coordinator","run_state":"running","status":"worki'
    b'ng","rule":"run_active","unread_mentions":0,"last_post_seq":31,"waiting_on":[],"last_'
    b'post_preview":"status heartbeat 6","run_open_since":null,"reason":null,"evidence_seq":nu'
    b'll,"next_actor":null,"state":"lead","state_reason":null,"verdict":null},{"name":"s-1'
    b'","role":"scout","run_state":"stopped","status":"done","rule":"latest_post_done"'
    b',"unread_mentions":2,"last_post_seq":20,"waiting_on":[],"last_post_preview":"[done]\\nAC'
    b'CEPT @w-wait","run_open_since":null,"reason":null,"evidence_seq":null,"next_actor":null,'
    b'"state":"done","state_reason":null,"verdict":{"kind":"none","seq":null,"by":[],"'
    b'pending":[]}},{"name":"v-1","role":"verifier","run_state":"stopped","status":"don'
    b'e","rule":"latest_post_done","unread_mentions":6,"last_post_seq":16,"waiting_on":[],"'
    b'last_post_preview":"[done]\\nREJECT @w-rej tests","run_open_since":null,"reason":null,"ev'
    b'idence_seq":null,"next_actor":null,"state":"done","state_reason":null,"verdict":{"kin'
    b'd":"none","seq":null,"by":[],"pending":[]}},{"name":"v-2","role":"verifier","ru'
    b'n_state":"stopped","status":"done","rule":"latest_post_done","unread_mentions":2,"l'
    b'ast_post_seq":11,"waiting_on":[],"last_post_preview":"[done]\\nACCEPT @w-acc","run_open_s'
    b'ince":null,"reason":null,"evidence_seq":null,"next_actor":null,"state":"done","state_'
    b'reason":null,"verdict":{"kind":"none","seq":null,"by":[],"pending":[]}},{"name":"'
    b'v-kill","role":"verifier","run_state":"killed","status":"done","rule":"member_kil'
    b'led","unread_mentions":2,"last_post_seq":null,"waiting_on":[],"last_post_preview":null,'
    b'"run_open_since":null,"reason":null,"evidence_seq":null,"next_actor":null,"state":"ret'
    b'ired","state_reason":null,"verdict":null},{"name":"w-acc","role":"worker","run_stat'
    b'e":"stopped","status":"done","rule":"latest_post_done","unread_mentions":2,"last_po'
    b'st_seq":9,"waiting_on":["v-1"],"last_post_preview":"[done] round 2 fixed","run_open_since":nu'
    b'll,"reason":null,"evidence_seq":null,"next_actor":null,"state":"awaiting_verdict","state_reaso'
    b'n":null,"verdict":{"kind":"none","seq":null,"by":["v-2"],"pending":["v-1"]}},'
    b'{"name":"w-both","role":"worker","run_state":"stopped","status":"done"'
    b',"rule":"latest_post_done","unread_mentions":4,"last_post_seq":12,"waiting_on":["v-1"],"la'
    b'st_post_preview":"[done] mixed candidate","run_open_since":null,"reason":null'
    b',"evidence_seq":null,"next_actor":null,"state":"awaiting_verdict","state_reason":'
    b'null,"verdict":{"kind":"none","seq":null,"by":["coordinator"],"pen'
    b'ding":["v-1"]}},{"name":"w-q","role":"worker","run_state":"stopped","status":"needs_at'
    b'tention","rule":"unanswered_question","unread_mentions":0,"last_post_seq":25,"waiting_o'
    b'n":["coordinator"],"last_post_preview":"Should we ship?","run_open_since":null,"reason'
    b'":"unanswered_question","evidence_seq":25,"next_actor":"coordinator","state":"waiting'
    b'","state_reason":null,"verdict":null},{"name":"w-q-ans","role":"worker","run_state'
    b'":"stopped","status":"idle","rule":"run_ended","unread_mentions":0,"last_post_seq"'
    b':23,"waiting_on":[],"last_post_preview":"Need sync?","run_open_since":null,"reason":nul'
    b'l,"evidence_seq":null,"next_actor":null,"state":"must_act","state_reason":"stopped_wit'
    b'hout_done","verdict":null},{"name":"w-read-rej","role":"worker","run_state":"stoppe'
    b'd","status":"done","rule":"latest_post_done","unread_mentions":1,"last_post_seq":17,'
    b'"waiting_on":[],"last_post_preview":"[done] ready","run_open_since":null,"reason":null,'
    b'"evidence_seq":null,"next_actor":null,"state":"must_act","state_reason":"rejected","'
    b'verdict":{"kind":"rejected","seq":18,"by":["coordinator"],"pending":[]}},{"name":'
    b'"w-rej","role":"worker","run_state":"stopped","status":"done","rule":'
    b'"latest_post_done","unread_mentions":4,"last_post_seq":15,"waiting_on":["v-1"],"last_post_pr'
    b'eview":"[done] api draft","run_open_since":null,"reason":null,"evidence_'
    b'seq":null,"next_actor":null,"state":"awaiting_verdict","state_reason":null,"ve'
    b'rdict":{"kind":"none","seq":null,"by":[],"pending":["v-1"]}},{"name":"w-stop",'
    b'"role":"worker","run_state":"stopped","status":"needs_attention","rule":"stopped_w'
    b'ith_unread_mentions","unread_mentions":2,"last_post_seq":21,"waiting_on":[],"last_post_pr'
    b'eview":"paused mid-way","run_open_since":null,"reason":"stopped_with_handoff","evidence'
    b'_seq":22,"next_actor":"coordinator","state":"must_act","state_reason":null,"verdict"'
    b':null},{"name":"w-wait","role":"worker","run_state":"stopped","status":"done","r'
    b'ule":"latest_post_done","unread_mentions":3,"last_post_seq":19,"waiting_on":["v-1"],"'
    b'last_post_preview":"[done] ui ready","run_open_since":null,"reason":null,"evidence_seq":'
    b'null,"next_actor":null,"state":"awaiting_verdict","state_reason":null,"verdict":{"kind'
    b'":"none","seq":null,"by":[],"pending":["v-1"]}}],"counts":{"done":9,"review":0,'
    b'"working":0,"needs_attention":2,"idle":1,"queued":0}},"stall":{"stalled":true,"reaso'
    b'n":"stopped_with_handoff","idle_seconds":605,"threshold_seconds":600,"last_activity_at":170'
    b'0000245,"evidence_seq":22,"next_actor":"coordinator","needs_you":true,"lead_turn_at":nu'
    b'll,"lead_told":false},"stall_episode":"f0ce128c0d50bd44","lead_ended":null,"thread_times'
    b'":{"th-core":{"start":1700000005,"end":1700000095,"reopened":false,"tasks":{"t-acc":{"sta'
    b'rt":1700000005,"end":1700000035,"reopened":true},"t-rej":{"start":1700000090,"end":170'
    b'0000095,"reopened":false},"t-both":{"start":1700000065,"end":1700000070,"reopened":false}'
    b'}},"th-review":{"start":1700000000,"end":null,"reopened":false,"tasks":{"t-wait":{"s'
    b'tart":1700000135,"end":1700000140,"reopened":false},"t-stop":{"start":1700000000,"end"'
    b':null,"reopened":false}}}},"verdicts":[{"seq":8,"by":"v-1","producer":"w-acc","kin'
    b'd":"rejected"},{"seq":11,"by":"v-2","producer":"w-acc","kind":"accepted"},{"seq'
    b'":13,"by":"v-1","producer":"w-acc","kind":"accepted"},{"seq":13,"by":"v-1","p'
    b'roducer":"w-both","kind":"accepted"},{"seq":13,"by":"v-1","producer":"w-both","'
    b'kind":"rejected"},{"seq":14,"by":"coordinator","producer":"w-both","kind":"accept'
    b'ed"},{"seq":16,"by":"v-1","producer":"w-rej","kind":"rejected"},{"seq":18,"by"'
    b':"coordinator","producer":"w-read-rej","kind":"rejected"}],"members":[{"swarm_id":'
    b'"sw_000000000001","name":"coordinator","role":"coordinator","option_hint":null,"work'
    b'space_policy":"inherit","owned_paths":[],"brief_seq":null,"run_state":"running","suba'
    b'gent_id":null,"child_session_id":null,"killed_at":null,"created_at":1700000000,"updated_a'
    b't":1700000000,"option":null,"dispatch_recorded":false,"dispatch_option":null},{"swarm_id'
    b'":"sw_000000000001","name":"s-1","role":"scout","option_hint":null,"workspace_polic'
    b'y":"inherit","owned_paths":[],"brief_seq":null,"run_state":"stopped","subagent_id":'
    b'"sa-s-1-1","child_session_id":"cs-s-1-1","killed_at":null,"created_at":1700000000,"upd'
    b'ated_at":1700000160,"option":null,"dispatch_recorded":false,"dispatch_option":null},{"swa'
    b'rm_id":"sw_000000000001","name":"v-1","role":"verifier","option_hint":null,"workspa'
    b'ce_policy":"inherit","owned_paths":[],"brief_seq":6,"run_state":"stopped","subagent_i'
    b'd":"sa-v-1-1","child_session_id":"cs-v-1-1","killed_at":null,"created_at":1700000000,'
    b'"updated_at":1700000110,"option":null,"dispatch_recorded":false,"dispatch_option":null},{'
    b'"swarm_id":"sw_000000000001","name":"v-2","role":"verifier","option_hint":null,"wo'
    b'rkspace_policy":"inherit","owned_paths":[],"brief_seq":null,"run_state":"stopped","su'
    b'bagent_id":"sa-v-2-1","child_session_id":"cs-v-2-1","killed_at":null,"created_at":1700'
    b'000000,"updated_at":1700000060,"option":null,"dispatch_recorded":false,"dispatch_option":'
    b'null},{"swarm_id":"sw_000000000001","name":"v-kill","role":"verifier","option_hint"'
    b':null,"workspace_policy":"inherit","owned_paths":[],"brief_seq":null,"run_state":"kill'
    b'ed","subagent_id":null,"child_session_id":null,"killed_at":1700000145,"created_at":17000'
    b'00000,"updated_at":1700000145,"option":null,"dispatch_recorded":false,"dispatch_option":n'
    b'ull},{"swarm_id":"sw_000000000001","name":"w-acc","role":"worker","option_hint":nul'
    b'l,"workspace_policy":"inherit","owned_paths":[],"brief_seq":1,"run_state":"stopped",'
    b'"subagent_id":"sa-w-acc-2","child_session_id":"cs-w-acc-2","killed_at":null,"created_a'
    b't":1700000000,"updated_at":1700000040,"option":null,"dispatch_recorded":false,"dispatch_o'
    b'ption":null},{"swarm_id":"sw_000000000001","name":"w-both","role":"worker","option_'
    b'hint":null,"workspace_policy":"inherit","owned_paths":[],"brief_seq":2,"run_state":"s'
    b'topped","subagent_id":"sa-w-both-1","child_session_id":"cs-w-both-1","killed_at":null,'
    b'"created_at":1700000000,"updated_at":1700000075,"option":null,"dispatch_recorded":false,'
    b'"dispatch_option":null},{"swarm_id":"sw_000000000001","name":"w-q","role":"worker",'
    b'"option_hint":null,"workspace_policy":"inherit","owned_paths":[],"brief_seq":null,"run'
    b'_state":"stopped","subagent_id":"sa-w-q-1","child_session_id":"cs-w-q-1","killed_at"'
    b':null,"created_at":1700000000,"updated_at":1700000215,"option":null,"dispatch_recorded":f'
    b'alse,"dispatch_option":null},{"swarm_id":"sw_000000000001","name":"w-q-ans","role":"'
    b'worker","option_hint":null,"workspace_policy":"inherit","owned_paths":[],"brief_seq":n'
    b'ull,"run_state":"stopped","subagent_id":"sa-w-q-ans-1","child_session_id":"cs-w-q-ans-'
    b'1","killed_at":null,"created_at":1700000000,"updated_at":1700000195,"option":null,"disp'
    b'atch_recorded":false,"dispatch_option":null},{"swarm_id":"sw_000000000001","name":"w-re'
    b'ad-rej","role":"worker","option_hint":null,"workspace_policy":"inherit","owned_paths'
    b'":[],"brief_seq":null,"run_state":"stopped","subagent_id":"sa-w-read-rej-1","child_se'
    b'ssion_id":"cs-w-read-rej-1","killed_at":null,"created_at":1700000000,"updated_at":170000'
    b'0125,"option":null,"dispatch_recorded":false,"dispatch_option":null},{"swarm_id":"sw_000'
    b'000000001","name":"w-rej","role":"worker","option_hint":null,"workspace_policy":"in'
    b'herit","owned_paths":[],"brief_seq":3,"run_state":"stopped","subagent_id":"sa-w-rej-1'
    b'","child_session_id":"cs-w-rej-1","killed_at":null,"created_at":1700000000,"updated_at'
    b'":1700000100,"option":null,"dispatch_recorded":false,"dispatch_option":null},{"swarm_id"'
    b':"sw_000000000001","name":"w-stop","role":"worker","option_hint":null,"workspace_pol'
    b'icy":"inherit","owned_paths":[],"brief_seq":4,"run_state":"stopped","subagent_id":"'
    b'sa-w-stop-1","child_session_id":"cs-w-stop-1","killed_at":null,"created_at":1700000000,'
    b'"updated_at":1700000175,"option":null,"dispatch_recorded":false,"dispatch_option":null},{'
    b'"swarm_id":"sw_000000000001","name":"w-wait","role":"worker","option_hint":null,"w'
    b'orkspace_policy":"inherit","owned_paths":[],"brief_seq":5,"run_state":"stopped","suba'
    b'gent_id":"sa-w-wait-1","child_session_id":"cs-w-wait-1","killed_at":null,"created_at":'
    b'1700000000,"updated_at":1700000145,"option":null,"dispatch_recorded":false,"dispatch_optio'
    b'n":null}],"runs":[{"id":1,"swarm_id":"sw_000000000001","member":"w-acc","subagent_i'
    b'd":"sa-w-acc-1","child_session_id":"cs-w-acc-1","delegation_id":"del-1","started_at"'
    b':1700000005,"ended_at":1700000015,"end_status":"completed","ended_with_unread":true,"sum'
    b'mary_redacted":null,"requested_option":null,"last_activity_at":null,"route_settled":false,'
    b'"model":"model-a","provider":"prov-a","reasoning_effort":null},{"id":2,"swarm_id":'
    b'"sw_000000000001","member":"v-1","subagent_id":"sa-v-1-1","child_session_id":"cs-v-1'
    b'-1","delegation_id":null,"started_at":1700000020,"ended_at":1700000110,"end_status":"co'
    b'mpleted","ended_with_unread":true,"summary_redacted":null,"requested_option":null,"last_a'
    b'ctivity_at":null,"route_settled":false,"model":null,"provider":null,"reasoning_effort":n'
    b'ull},{"id":3,"swarm_id":"sw_000000000001","member":"w-acc","subagent_id":"sa-w-acc-2'
    b'","child_session_id":"cs-w-acc-2","delegation_id":null,"started_at":1700000030,"ended_a'
    b't":1700000040,"end_status":"completed","ended_with_unread":false,"summary_redacted":null'
    b',"requested_option":null,"last_activity_at":null,"route_settled":false,"model":null,"pro'
    b'vider":null,"reasoning_effort":null},{"id":4,"swarm_id":"sw_000000000001","member":"v'
    b'-2","subagent_id":"sa-v-2-1","child_session_id":"cs-v-2-1","delegation_id":null,"star'
    b'ted_at":1700000045,"ended_at":1700000060,"end_status":"completed","ended_with_unread":tr'
    b'ue,"summary_redacted":null,"requested_option":null,"last_activity_at":null,"route_settled'
    b'":false,"model":null,"provider":null,"reasoning_effort":null},{"id":5,"swarm_id":"sw_'
    b'000000000001","member":"w-both","subagent_id":"sa-w-both-1","child_session_id":"cs-w-'
    b'both-1","delegation_id":null,"started_at":1700000065,"ended_at":1700000075,"end_status":'
    b'"completed","ended_with_unread":true,"summary_redacted":null,"requested_option":null,"la'
    b'st_activity_at":null,"route_settled":false,"model":null,"provider":null,"reasoning_effort'
    b'":null},{"id":6,"swarm_id":"sw_000000000001","member":"w-rej","subagent_id":"sa-w-r'
    b'ej-1","child_session_id":"cs-w-rej-1","delegation_id":null,"started_at":1700000090,"end'
    b'ed_at":1700000100,"end_status":"completed","ended_with_unread":true,"summary_redacted":n'
    b'ull,"requested_option":null,"last_activity_at":null,"route_settled":false,"model":null,"'
    b'provider":null,"reasoning_effort":null},{"id":7,"swarm_id":"sw_000000000001","member":'
    b'"w-read-rej","subagent_id":"sa-w-read-rej-1","child_session_id":"cs-w-read-rej-1","del'
    b'egation_id":null,"started_at":1700000115,"ended_at":1700000125,"end_status":"completed",'
    b'"ended_with_unread":true,"summary_redacted":null,"requested_option":null,"last_activity_at'
    b'":null,"route_settled":false,"model":null,"provider":null,"reasoning_effort":null},{"id'
    b'":8,"swarm_id":"sw_000000000001","member":"w-wait","subagent_id":"sa-w-wait-1","chi'
    b'ld_session_id":"cs-w-wait-1","delegation_id":null,"started_at":1700000135,"ended_at":170'
    b'0000145,"end_status":"completed","ended_with_unread":true,"summary_redacted":null,"reque'
    b'sted_option":null,"last_activity_at":null,"route_settled":false,"model":null,"provider":'
    b'null,"reasoning_effort":null},{"id":9,"swarm_id":"sw_000000000001","member":"s-1","s'
    b'ubagent_id":"sa-s-1-1","child_session_id":"cs-s-1-1","delegation_id":null,"started_at"'
    b':1700000150,"ended_at":1700000160,"end_status":"completed","ended_with_unread":true,"sum'
    b'mary_redacted":null,"requested_option":null,"last_activity_at":null,"route_settled":false,'
    b'"model":null,"provider":null,"reasoning_effort":null},{"id":10,"swarm_id":"sw_00000000'
    b'0001","member":"w-stop","subagent_id":"sa-w-stop-1","child_session_id":"cs-w-stop-1"'
    b',"delegation_id":null,"started_at":1700000165,"ended_at":1700000175,"end_status":"comple'
    b'ted","ended_with_unread":false,"summary_redacted":null,"requested_option":null,"last_acti'
    b'vity_at":null,"route_settled":false,"model":null,"provider":null,"reasoning_effort":null'
    b'},{"id":11,"swarm_id":"sw_000000000001","member":"w-q-ans","subagent_id":"sa-w-q-ans'
    b'-1","child_session_id":"cs-w-q-ans-1","delegation_id":null,"started_at":1700000185,"end'
    b'ed_at":1700000195,"end_status":"completed","ended_with_unread":false,"summary_redacted":'
    b'null,"requested_option":null,"last_activity_at":null,"route_settled":false,"model":null,'
    b'"provider":null,"reasoning_effort":null},{"id":12,"swarm_id":"sw_000000000001","member'
    b'":"w-q","subagent_id":"sa-w-q-1","child_session_id":"cs-w-q-1","delegation_id":null,'
    b'"started_at":1700000205,"ended_at":1700000215,"end_status":"completed","ended_with_unrea'
    b'd":false,"summary_redacted":null,"requested_option":null,"last_activity_at":null,"route_s'
    b'ettled":false,"model":null,"provider":null,"reasoning_effort":null}],"messages":[{"swar'
    b'm_id":"sw_000000000001","seq":25,"author":"w-q","kind":"post","text":"Should we s'
    b'hip?","mentions":[],"mention_all":false,"refs":[],"created_at":1700000210},{"swarm_id"'
    b':"sw_000000000001","seq":26,"author":"coordinator","kind":"post","text":"status he'
    b'artbeat 1","mentions":[],"mention_all":false,"refs":[],"created_at":1700000220},{"swarm'
    b'_id":"sw_000000000001","seq":27,"author":"coordinator","kind":"post","text":"stat'
    b'us heartbeat 2","mentions":[],"mention_all":false,"refs":[],"created_at":1700000225},{"'
    b'swarm_id":"sw_000000000001","seq":28,"author":"coordinator","kind":"post","text":'
    b'"status heartbeat 3","mentions":[],"mention_all":false,"refs":[],"created_at":170000023'
    b'0},{"swarm_id":"sw_000000000001","seq":29,"author":"coordinator","kind":"post","te'
    b'xt":"status heartbeat 4","mentions":[],"mention_all":false,"refs":[],"created_at":1700'
    b'000235},{"swarm_id":"sw_000000000001","seq":30,"author":"coordinator","kind":"post"'
    b',"text":"status heartbeat 5","mentions":[],"mention_all":false,"refs":[],"created_at"'
    b':1700000240},{"swarm_id":"sw_000000000001","seq":31,"author":"coordinator","kind":"p'
    b'ost","text":"status heartbeat 6","mentions":[],"mention_all":false,"refs":[],"created'
    b'_at":1700000245}],"has_more":false}'
)

EXPECTED_UNCHANGED_DETAIL_JSON: bytes = (
    b'{"id":"sw_000000000001","rev":59,"unchanged":true,"overview":{"members":[{"name":"'
    b'coordinator","role":"coordinator","run_state":"running","status":"working","rule":'
    b'"run_active","unread_mentions":0,"last_post_seq":31,"waiting_on":[],"last_post_preview"'
    b':"status heartbeat 6","run_open_since":null,"reason":null,"evidence_seq":null,"next_acto'
    b'r":null,"state":"lead","state_reason":null,"verdict":null},{"name":"s-1","role":"'
    b'scout","run_state":"stopped","status":"done","rule":"latest_post_done","unread_ment'
    b'ions":2,"last_post_seq":20,"waiting_on":[],"last_post_preview":"[done]\\nACCEPT @w-wait"'
    b',"run_open_since":null,"reason":null,"evidence_seq":null,"next_actor":null,"state":"do'
    b'ne","state_reason":null,"verdict":{"kind":"none","seq":null,"by":[],"pending":[]}}'
    b',{"name":"v-1","role":"verifier","run_state":"stopped","status":"done","rule":'
    b'"latest_post_done","unread_mentions":6,"last_post_seq":16,"waiting_on":[],"last_post_pre'
    b'view":"[done]\\nREJECT @w-rej tests","run_open_since":null,"reason":null,"evidence_seq":'
    b'null,"next_actor":null,"state":"done","state_reason":null,"verdict":{"kind":"none",'
    b'"seq":null,"by":[],"pending":[]}},{"name":"v-2","role":"verifier","run_state":"s'
    b'topped","status":"done","rule":"latest_post_done","unread_mentions":2,"last_post_seq'
    b'":11,"waiting_on":[],"last_post_preview":"[done]\\nACCEPT @w-acc","run_open_since":null,'
    b'"reason":null,"evidence_seq":null,"next_actor":null,"state":"done","state_reason":nul'
    b'l,"verdict":{"kind":"none","seq":null,"by":[],"pending":[]}},{"name":"v-kill","r'
    b'ole":"verifier","run_state":"killed","status":"done","rule":"member_killed","unre'
    b'ad_mentions":2,"last_post_seq":null,"waiting_on":[],"last_post_preview":null,"run_open_si'
    b'nce":null,"reason":null,"evidence_seq":null,"next_actor":null,"state":"retired","stat'
    b'e_reason":null,"verdict":null},{"name":"w-acc","role":"worker","run_state":"stopped'
    b'","status":"done","rule":"latest_post_done","unread_mentions":2,"last_post_seq":9,"'
    b'waiting_on":["v-1"],"last_post_preview":"[done] round 2 fixed","run_open_since":null,"reason"'
    b':null,"evidence_seq":null,"next_actor":null,"state":"awaiting_verdict","state_reason":null,"ve'
    b'rdict":{"kind":"none","seq":null,"by":["v-2"],"pending":["v-1"]}},{"name":"w'
    b'-both","role":"worker","run_state":"stopped","status":"done","rule":"late'
    b'st_post_done","unread_mentions":4,"last_post_seq":12,"waiting_on":["v-1"],"last_post_previ'
    b'ew":"[done] mixed candidate","run_open_since":null,"reason":null,"eviden'
    b'ce_seq":null,"next_actor":null,"state":"awaiting_verdict","state_reason":null,'
    b'"verdict":{"kind":"none","seq":null,"by":["coordinator"],"pending":["v-1"]}},{'
    b'"name":"w-q","role":"worker","run_state":"stopped","status":"needs_attention","r'
    b'ule":"unanswered_question","unread_mentions":0,"last_post_seq":25,"waiting_on":["coordi'
    b'nator"],"last_post_preview":"Should we ship?","run_open_since":null,"reason":"unanswere'
    b'd_question","evidence_seq":25,"next_actor":"coordinator","state":"waiting","state_rea'
    b'son":null,"verdict":null},{"name":"w-q-ans","role":"worker","run_state":"stopped",'
    b'"status":"idle","rule":"run_ended","unread_mentions":0,"last_post_seq":23,"waiting_o'
    b'n":[],"last_post_preview":"Need sync?","run_open_since":null,"reason":null,"evidence_se'
    b'q":null,"next_actor":null,"state":"must_act","state_reason":"stopped_without_done","v'
    b'erdict":null},{"name":"w-read-rej","role":"worker","run_state":"stopped","status":'
    b'"done","rule":"latest_post_done","unread_mentions":1,"last_post_seq":17,"waiting_on":'
    b'[],"last_post_preview":"[done] ready","run_open_since":null,"reason":null,"evidence_seq'
    b'":null,"next_actor":null,"state":"must_act","state_reason":"rejected","verdict":{"k'
    b'ind":"rejected","seq":18,"by":["coordinator"],"pending":[]}},{"name":"w-rej","rol'
    b'e":"worker","run_state":"stopped","status":"done","rule":"latest_post_done'
    b'","unread_mentions":4,"last_post_seq":15,"waiting_on":["v-1"],"last_post_preview":"[done]'
    b' api draft","run_open_since":null,"reason":null,"evidence_seq":null,"next_'
    b'actor":null,"state":"awaiting_verdict","state_reason":null,"verdict":{"kind'
    b'":"none","seq":null,"by":[],"pending":["v-1"]}},{"name":"w-stop","role":"work'
    b'er","run_state":"stopped","status":"needs_attention","rule":"stopped_with_unread_ment'
    b'ions","unread_mentions":2,"last_post_seq":21,"waiting_on":[],"last_post_preview":"pause'
    b'd mid-way","run_open_since":null,"reason":"stopped_with_handoff","evidence_seq":22,"nex'
    b't_actor":"coordinator","state":"must_act","state_reason":null,"verdict":null},{"name'
    b'":"w-wait","role":"worker","run_state":"stopped","status":"done","rule":"latest'
    b'_post_done","unread_mentions":3,"last_post_seq":19,"waiting_on":["v-1"],"last_post_prev'
    b'iew":"[done] ui ready","run_open_since":null,"reason":null,"evidence_seq":null,"next_ac'
    b'tor":null,"state":"awaiting_verdict","state_reason":null,"verdict":{"kind":"none","'
    b'seq":null,"by":[],"pending":["v-1"]}}],"counts":{"done":9,"review":0,"working":0,'
    b'"needs_attention":2,"idle":1,"queued":0}},"stall":{"stalled":true,"reason":"stopped_wi'
    b'th_handoff","idle_seconds":605,"threshold_seconds":600,"last_activity_at":1700000245,"evid'
    b'ence_seq":22,"next_actor":"coordinator","needs_you":true,"lead_turn_at":null,"lead_told'
    b'":false},"stall_episode":"f0ce128c0d50bd44","lead_ended":null}'
)


class _FakeClock:
    def __init__(self, start: float = float(T0)) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class _TokenSeq:
    def __init__(self) -> None:
        self.n = 0

    def __call__(self, nbytes: int = 16) -> str:
        self.n += 1
        return f"{self.n:0{nbytes * 2}x}"


def _canonical_json_bytes(body: dict[str, Any]) -> bytes:
    return json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


EXPECTED_BRIEF_TITLES: dict[str, str | None] = {
    COORDINATOR_NAME: None,
    "s-1": None,
    "v-1": "Verify @w-acc @w-rej @w-both",
    "v-2": None,
    "v-kill": None,
    "w-acc": "Build core with @v-1",
    "w-both": "Build mixed with @v-1",
    "w-q": None,
    "w-q-ans": None,
    "w-read-rej": None,
    "w-rej": "Build api with @v-1",
    "w-stop": "Pair with @w-acc and @all",
    "w-wait": "Build ui with @v-1 @v-kill",
}


def _pop_brief_titles(body: dict[str, Any]) -> dict[str, str | None]:
    return {member["name"]: member.pop("brief_title") for member in body["members"]}


# Counted by hand in the fixture below: every call of `post`, without the six briefs.
# The verdicts as (seq, producer, the [done] that it counts for).
EXPECTED_DELIVERIES: list[tuple[int, str, int]] = [
    (8, "w-acc", 7),
    (11, "w-acc", 9),
    (13, "w-acc", 7),
    (13, "w-both", 0),
    (13, "w-both", 0),
    (14, "w-both", 12),
    (16, "w-rej", 0),
    (18, "w-read-rej", 17),
]

EXPECTED_POST_COUNTS: dict[str, int] = {
    COORDINATOR_NAME: 10,
    "s-1": 1,
    "v-1": 3,
    "v-2": 2,
    "v-kill": 0,
    "w-acc": 2,
    "w-both": 1,
    "w-q": 1,
    "w-q-ans": 1,
    "w-read-rej": 1,
    "w-rej": 1,
    "w-stop": 1,
    "w-wait": 1,
}


def _pop_post_counts(body: dict[str, Any]) -> dict[str, int]:
    return {member["name"]: member.pop("post_count") for member in body["members"]}


def _pop_models(body: dict[str, Any]) -> dict[int, dict[str, str]]:
    return {run["id"]: run.pop("models") for run in body["runs"] if "models" in run}


def _pop_deliveries(body: dict[str, Any]) -> list[tuple[int, str, int]]:
    return [(event["seq"], event["producer"], event.pop("delivery")) for event in body.get("verdicts", ())]


def _create_parity_swarms(board: SwarmBoard) -> str:
    swarm = board.create_swarm(
        SwarmSpec(
            title="Issue 500 Parity Swarm",
            lead_session_id="lead-parity-500",
            lead_conversation_id="conv-parity-500",
            goal="Verify exact byte-for-byte detail parity",
            plan={
                "threads": [
                    {
                        "id": "th-core",
                        "title": "Core",
                        "tasks": [
                            {"id": "t-acc", "title": "Accepted work", "owner": "w-acc"},
                            {"id": "t-rej", "title": "Rejected work", "owner": "w-rej"},
                            {"id": "t-both", "title": "Mixed verdict", "owner": "w-both"},
                        ],
                    },
                    {
                        "id": "th-review",
                        "title": "Review",
                        "tasks": [
                            {"id": "t-wait", "title": "Awaiting verdict", "owner": "w-wait"},
                            {"id": "t-stop", "title": "Stopped work", "owner": "w-stop"},
                        ],
                    },
                ]
            },
            members=(
                MemberSpec(name="w-acc", role="worker", brief="Build core with @v-1"),
                MemberSpec(name="w-both", role="worker", brief="Build mixed with @v-1"),
                MemberSpec(name="w-q", role="worker"),
                MemberSpec(name="w-q-ans", role="worker"),
                MemberSpec(name="w-read-rej", role="worker"),
                MemberSpec(name="w-rej", role="worker", brief="Build api with @v-1"),
                MemberSpec(name="w-stop", role="worker", brief="Pair with @w-acc and @all"),
                MemberSpec(name="w-wait", role="worker", brief="Build ui with @v-1 @v-kill"),
                MemberSpec(name="v-1", role="verifier", brief="Verify @w-acc @w-rej @w-both"),
                MemberSpec(name="v-2", role="verifier"),
                MemberSpec(name="v-kill", role="verifier"),
                MemberSpec(name="s-1", role="scout"),
            ),
            max_live_members=20,
        )
    )
    # Second Swarm in the same DB to verify multi-swarm isolation in parity output.
    other = board.create_swarm(
        SwarmSpec(
            title="Distractor Swarm",
            lead_session_id="lead-other-500",
            lead_conversation_id="conv-other-500",
            members=(
                MemberSpec(name="w-acc", role="worker", brief="Other @v-1"),
                MemberSpec(name="v-1", role="verifier"),
            ),
        )
    )
    board.post_message(other.id, MessageDraft(author="v-1", text="[done]\nREJECT @w-acc other"))
    board.post_message(other.id, MessageDraft(author=COORDINATOR_NAME, text="@all @w-acc noise"))
    return swarm.id


def _seed_parity_activity(board: SwarmBoard, clock: _FakeClock, sid: str) -> None:
    def start(name: str, suffix: str = "1") -> None:
        clock.advance(5)
        board.bind_member_run(
            sid,
            name,
            RunBinding(
                subagent_id=f"sa-{name}-{suffix}",
                child_session_id=f"cs-{name}-{suffix}",
                parent_session_id="lead-parity-500",
            ),
        )

    def stop(name: str, suffix: str = "1") -> None:
        clock.advance(5)
        board.finish_member_run(f"cs-{name}-{suffix}")

    def post(author: str, text: str) -> int:
        clock.advance(5)
        return board.post_message(sid, MessageDraft(author=author, text=text)).message.seq

    board.record_member_dispatches(
        sid,
        (
            MemberDispatch(member="w-acc", subagent_id="sa-w-acc-1", delegation_id="del-1"),
            MemberDispatch(member="w-stop"),
        ),
    )

    # Round 1: w-acc delivers, v-1 rejects, w-acc resumes and re-delivers.
    start("w-acc", "1")
    board.record_run_models(
        sid, (RunModelReport(subagent_id="sa-w-acc-1", model="model-a", provider="prov-a"),)
    )
    post("w-acc", "[done] round 1")
    stop("w-acc", "1")
    start("v-1", "1")
    post("v-1", "[done]\nREJECT @w-acc api-shape")
    board.read_messages(sid, reader="w-acc", query=ReadQuery(limit=50))
    start("w-acc", "2")
    post("w-acc", "[done] round 2 fixed")
    stop("w-acc", "2")
    # v-2 links w-acc via non-[done] post, then accepts; v-1 accepts too (unread for w-acc).
    start("v-2", "1")
    post("v-2", "checking @w-acc")
    post("v-2", "[done]\nACCEPT @w-acc")
    stop("v-2", "1")

    # w-both delivers, receives single post with BOTH ACCEPT and REJECT plus reverse-roster ACCEPT.
    start("w-both", "1")
    post("w-both", "[done] mixed candidate")
    stop("w-both", "1")
    post("v-1", "[done]\nACCEPT @w-both\nREJECT @w-both edge\nACCEPT @w-acc")
    post(COORDINATOR_NAME, "ACCEPT @w-both")

    # w-rej delivers and stops; v-1 posts unread REJECT after w-rej's latest [done].
    start("w-rej", "1")
    post("w-rej", "[done] api draft")
    stop("w-rej", "1")
    post("v-1", "[done]\nREJECT @w-rej tests")
    stop("v-1", "1")

    # w-read-rej delivers, Lead rejects, w-read-rej reads through exact reject seq.
    start("w-read-rej", "1")
    post("w-read-rej", "[done] ready")
    stop("w-read-rej", "1")
    rej_seq = post(COORDINATOR_NAME, "REJECT @w-read-rej spec")
    board.read_messages(sid, reader="w-read-rej", query=ReadQuery(limit=100))
    current = board.get_swarm(sid)
    assert current is not None and current.head_seq == rej_seq

    _seed_tail_and_questions(board, sid, start, stop, post)
    clock.advance(605)


def _seed_tail_and_questions(
    board: SwarmBoard,
    sid: str,
    start: Any,
    stop: Any,
    post: Any,
) -> None:
    # w-wait delivers; v-kill is killed so only v-1 stays pending; scout ACCEPT is ignored.
    start("w-wait", "1")
    post("w-wait", "[done] ui ready")
    stop("w-wait", "1")
    board.kill_member(sid, "v-kill")
    start("s-1", "1")
    post("s-1", "[done]\nACCEPT @w-wait")
    stop("s-1", "1")

    # w-stop stops without [done] and receives direct mention + @all.
    start("w-stop", "1")
    board.read_messages(sid, reader="w-stop", query=ReadQuery(limit=100))
    post("w-stop", "paused mid-way")
    stop("w-stop", "1")
    post(COORDINATOR_NAME, "@w-stop please resume")

    # w-q-ans asks before @all then reads @all (mentioned_after_latest_post=True, unread=0).
    start("w-q-ans", "1")
    board.read_messages(sid, reader="w-q-ans", query=ReadQuery(limit=100))
    post("w-q-ans", "Need sync?")
    stop("w-q-ans", "1")
    post(COORDINATOR_NAME, "@all sync update")
    board.read_messages(sid, reader="w-q-ans", query=ReadQuery(limit=100))

    # w-q reads everything including @all, asks an unanswered question, and stops cleanly.
    start("w-q", "1")
    board.read_messages(sid, reader="w-q", query=ReadQuery(limit=100))
    post("w-q", "Should we ship?")
    stop("w-q", "1")

    # Extra posts so tail=8 leaves briefs and round-1 verdicts outside the message window.
    for i in range(1, 7):
        post(COORDINATOR_NAME, f"status heartbeat {i}")


def _build_parity_fixture(db_path: Path) -> tuple[str, _FakeClock, dict[str, Any]]:
    clock = _FakeClock()
    tokens = _TokenSeq()
    config: dict[str, Any] = {
        "model": {"default": "lead-model"},
        "delegation": {"independent_completions": True, "worktree_isolation": False},
        "plugins": {
            "entries": {
                "swarm-board": {
                    "allow_gateway_injection": True,
                    "settings": {
                        "stall_minutes": 10,
                        "language": "en",
                        "member_models": "subagents",
                        "show_last_action": False,
                    },
                }
            }
        },
    }
    with (
        mock.patch("swarm_board.core.board.secrets.token_hex", side_effect=tokens),
        mock.patch("swarm_board.core.plan_state.secrets.token_hex", side_effect=tokens),
    ):
        board = SwarmBoard(db_path, clock=clock)
        sid = _create_parity_swarms(board)
        _seed_parity_activity(board, clock, sid)
    return sid, clock, config


class TestDetailApiByteParity500(unittest.TestCase):
    """Exact byte-for-byte parity of /swarms/<id> detail JSON against base 7a57276."""

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-agy500-parity-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "swarm.db"
        self.sid, self.clock, self.config = _build_parity_fixture(self.db_path)
        self.ctx = ApiContext(db_path=self.db_path, config_reader=lambda: self.config, clock=self.clock)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_full_detail_response_matches_base_bytes_exactly(self) -> None:
        resp = dispatch(self.ctx, "GET", f"/swarms/{self.sid}", {"tail": "8"})
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.body.pop("open_decisions"), 0)  # added after the capture
        self.assertEqual(_pop_deliveries(resp.body), EXPECTED_DELIVERIES)  # added after the capture
        self.assertEqual(_pop_brief_titles(resp.body), EXPECTED_BRIEF_TITLES)  # added after the capture
        self.assertEqual(_pop_post_counts(resp.body), EXPECTED_POST_COUNTS)  # added after the capture
        self.assertEqual(_pop_models(resp.body), {1: {"reported_by_host": "model-a"}})  # added after it too
        self.assertEqual(_canonical_json_bytes(resp.body), EXPECTED_FULL_DETAIL_JSON)

    def test_delta_detail_response_matches_base_bytes_exactly(self) -> None:
        resp = dispatch(self.ctx, "GET", f"/swarms/{self.sid}", {"since": "24"})
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.body.pop("open_decisions"), 0)  # added after the capture
        self.assertEqual(_pop_deliveries(resp.body), EXPECTED_DELIVERIES)  # added after the capture
        self.assertEqual(_pop_brief_titles(resp.body), EXPECTED_BRIEF_TITLES)  # added after the capture
        self.assertEqual(_pop_post_counts(resp.body), EXPECTED_POST_COUNTS)  # added after the capture
        self.assertEqual(_pop_models(resp.body), {1: {"reported_by_host": "model-a"}})  # added after it too
        self.assertEqual(_canonical_json_bytes(resp.body), EXPECTED_DELTA_DETAIL_JSON)

    def test_unchanged_detail_response_matches_base_bytes_exactly(self) -> None:
        full_body = json.loads(EXPECTED_FULL_DETAIL_JSON.decode("utf-8"))
        resp = dispatch(
            self.ctx,
            "GET",
            f"/swarms/{self.sid}",
            {"rev": str(full_body["rev"]), "since": str(full_body["head_seq"])},
        )
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.body.pop("open_decisions"), 0)  # added after the capture
        self.assertEqual(_canonical_json_bytes(resp.body), EXPECTED_UNCHANGED_DETAIL_JSON)


if __name__ == "__main__":
    unittest.main()
