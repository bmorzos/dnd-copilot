"""Unit tests for Google Drive campaign archive sync & search."""

import importlib.util
from pathlib import Path
import sys

sys.dont_write_bytecode = True

import tempfile
import unittest

ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

import gdrive_sync

_LS_SPEC = importlib.util.spec_from_file_location("local_server", ROOT_DIR / "local-server.py")
local_server_mod = importlib.util.module_from_spec(_LS_SPEC)
_LS_SPEC.loader.exec_module(local_server_mod)


SAMPLE_SUMMARIES_MD = """# **D&D Campaign Summaries: The B.U.G.S.**

## **Session 12: Bargains at Stonehill**

Date: May 26, 2025

Summary: **Gundren Rockseeker** thanked the party for clearing Cragmaw Hideout and introduced **Sildar Hallwinter**.

## **Session 68: Secrets Under Phandalin**

Date: Nov 5, 2026

Summary: **Gwen** connected the ZORD graffiti to **Zorzula's Rest** and revealed a duergar axe under the well.
"""


class GdriveSyncTests(unittest.TestCase):
    """Tests URL parsing, summary parsing, full-text search, and bundle portability."""

    def test_extract_drive_id(self):
        self.assertEqual(
            gdrive_sync.extract_drive_id(
                "https://drive.google.com/drive/folders/1tEt4H3yfD94K3ReX5UU-U1Pft0Enm4sU?usp=sharing"
            ),
            "1tEt4H3yfD94K3ReX5UU-U1Pft0Enm4sU",
        )
        self.assertEqual(
            gdrive_sync.extract_drive_id(
                "https://docs.google.com/document/d/1CScT1IcjnRzKs6oalSqXScjHIy0_BCZYR83TBjtl87k/edit"
            ),
            "1CScT1IcjnRzKs6oalSqXScjHIy0_BCZYR83TBjtl87k",
        )
        self.assertEqual(
            gdrive_sync.extract_drive_id("1eUp4_B6KOLWvwiivCXhly7jBYO9xKb6CbbqcBvxIs7Y"),
            "1eUp4_B6KOLWvwiivCXhly7jBYO9xKb6CbbqcBvxIs7Y",
        )

    def test_parse_summaries_search_and_bundle_roundtrip(self):
        parsed = gdrive_sync.parse_master_summaries_md(SAMPLE_SUMMARIES_MD)
        self.assertEqual(len(parsed), 2)
        self.assertEqual(parsed[0]["sessionNumber"], 68)
        self.assertIn("Zorzula's Rest", parsed[0]["summary"])

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            orig_paths = (
                gdrive_sync.CACHE_DIR,
                gdrive_sync.TRANSCRIPTS_DIR,
                gdrive_sync.INDEX_FILE,
                gdrive_sync.SUMMARIES_MD_FILE,
                gdrive_sync.BACKSTORIES_TXT_FILE,
                gdrive_sync.CONFIG_FILE,
                gdrive_sync.TOKEN_FILE,
                gdrive_sync.OAUTH_CLIENT_FILE,
            )
            try:
                gdrive_sync.CACHE_DIR = tmp_path / "cache"
                gdrive_sync.TRANSCRIPTS_DIR = gdrive_sync.CACHE_DIR / "transcripts"
                gdrive_sync.INDEX_FILE = gdrive_sync.CACHE_DIR / "index.json"
                gdrive_sync.SUMMARIES_MD_FILE = gdrive_sync.CACHE_DIR / "summaries.md"
                gdrive_sync.BACKSTORIES_TXT_FILE = gdrive_sync.CACHE_DIR / "backstories.txt"
                gdrive_sync.CONFIG_FILE = tmp_path / "config.json"
                gdrive_sync.TOKEN_FILE = tmp_path / "token.json"
                gdrive_sync.OAUTH_CLIENT_FILE = tmp_path / "oauth.json"

                bundle_in = {
                    "version": 1,
                    "kind": "dnd-copilot-drive-archive",
                    "folderId": "folder1234567890",
                    "summariesMd": SAMPLE_SUMMARIES_MD,
                    "backstoriesTxt": "Gonloar swore an oath to Moradin after the mine collapse killed his kin.",
                    "transcripts": [
                        {
                            "id": "file69",
                            "name": "BUGS 69 11-12-2026.txt",
                            "text": "[Speaker 1]\nScrap warned us the glowing green boss at Zorzula's Rest fears only fire.\n",
                        }
                    ],
                }
                status = gdrive_sync.import_archive_bundle(bundle_in)
                self.assertEqual(status["cachedTranscriptCount"], 1)
                self.assertEqual(status["cachedSummaryCount"], 2)
                self.assertTrue(status["hasBackstories"])
                self.assertTrue(status["autoSyncEnabled"])
                self.assertEqual(status["autoSyncIntervalMinutes"], 10)

                mysteries = gdrive_sync.extract_campaign_mysteries()
                self.assertTrue(len(mysteries["openMysteries"]) >= 1)
                self.assertTrue(any("Zorzula" in m["excerpt"] for m in mysteries["openMysteries"]))

                listed = gdrive_sync.list_cached_transcripts()
                self.assertEqual(len(listed), 1)
                latest_tr = gdrive_sync.get_cached_transcript("latest")
                self.assertEqual(latest_tr["name"], "BUGS 69 11-12-2026.txt")
                self.assertIn("Scrap warned us", latest_tr["text"])

                res = gdrive_sync.search_campaign_archive("Who is the glowing green boss at Zorzula's Rest?")
                self.assertTrue(len(res["recentSummaries"]) >= 1)
                self.assertTrue(len(res["matchedSummaries"]) >= 1)
                self.assertTrue(len(res["matchedSnippets"]) >= 1)
                self.assertIn("Zorzula's Rest", res["contextText"])
                self.assertIn("BUGS 69", res["contextText"])

                exported = gdrive_sync.export_archive_bundle()
                self.assertEqual(len(exported["transcripts"]), 1)
                self.assertIn("Moradin", exported["backstoriesTxt"])
            finally:
                (
                    gdrive_sync.CACHE_DIR,
                    gdrive_sync.TRANSCRIPTS_DIR,
                    gdrive_sync.INDEX_FILE,
                    gdrive_sync.SUMMARIES_MD_FILE,
                    gdrive_sync.BACKSTORIES_TXT_FILE,
                    gdrive_sync.CONFIG_FILE,
                    gdrive_sync.TOKEN_FILE,
                    gdrive_sync.OAUTH_CLIENT_FILE,
                ) = orig_paths

    def test_detect_transcript_highlights_finds_puzzle_social_combat(self):
        lines = (
            ["Harbin asks about a bargain and persuasion deal at the tavern?"] * 120
            + ["Roll for initiative! Attack roll 18 deals 14 damage! Bloodied!"] * 120
            + ["A dwarven riddle inscription etched into the hollow door runes!"] * 120
        )
        hi = gdrive_sync.detect_transcript_highlights("\n".join(lines))
        self.assertGreater(hi["puzzle"]["score"], 0)
        self.assertGreater(hi["puzzle"]["startPct"], hi["combat"]["startPct"])
        self.assertLess(hi["social"]["startPct"], hi["combat"]["startPct"])
        self.assertIn("riddle", hi["puzzle"]["snippet"].lower())

    def test_local_profile_save_load_prevents_empty_overwrite(self):
        with tempfile.TemporaryDirectory() as tmp:
            pfile = Path(tmp) / ".copilot-profile.json"
            real_profile = {
                "version": 4,
                "settings": {"geminiApiKey": "AIza_dummy"},
                "partyGroups": {"activeGroupName": "B.U.G.S.", "groups": {"B.U.G.S.": {"characters": [{"id": "141442264", "name": "Raine"}]}}},
                "state": {"party": [{"id": "141442264", "name": "Raine"}]}
            }
            empty_demo = {
                "version": 4,
                "state": {"party": [{"id": "demo-lyra", "name": "Lyra"}]}
            }
            res1 = local_server_mod.save_local_profile(real_profile, profile_path=pfile)
            self.assertTrue(res1["ok"])
            self.assertTrue(res1["hasRealParty"])

            res2 = local_server_mod.save_local_profile(empty_demo, profile_path=pfile)
            self.assertEqual(res2.get("skipped"), "preserved-existing-real-party")

            loaded = local_server_mod.load_local_profile(profile_path=pfile)
            self.assertTrue(local_server_mod.has_real_party(loaded))
            self.assertEqual(loaded["state"]["party"][0]["name"], "Raine")

    def test_abovevtt_roll_relay_dedupes_and_filters_since(self):
        with local_server_mod.ABOVEVTT_ROLLS_LOCK:
            local_server_mod.ABOVEVTT_ROLLS.clear()
        r1 = local_server_mod.append_abovevtt_rolls(
            [{"fingerprint": "fp-raine-wis-14", "actor": "Raine", "action": "WIS Save", "kind": "save", "total": 14}],
            source_page="https://www.dndbeyond.com/characters/141442264?abovevtt=true",
        )
        self.assertEqual(r1["added"], 1)
        ts1 = r1["lastReceivedAt"]
        dup = local_server_mod.append_abovevtt_rolls([{"fingerprint": "fp-raine-wis-14", "actor": "Raine", "total": 14}])
        self.assertEqual(dup["added"], 0)
        since_zero = local_server_mod.get_abovevtt_rolls_since(0)
        self.assertEqual(len(since_zero["rolls"]), 1)
        since_after = local_server_mod.get_abovevtt_rolls_since(ts1)
        self.assertEqual(len(since_after["rolls"]), 0)

    def test_abovevtt_command_queue_claim_heartbeat_and_expiry(self):
        with local_server_mod.ABOVEVTT_COMMANDS_LOCK:
            local_server_mod.ABOVEVTT_COMMANDS.clear()
            local_server_mod.ABOVEVTT_CMD_SEQ = 0
            local_server_mod.LAST_ABOVEVTT_POLL_MS = 0

        t0 = 1_000_000
        self.assertFalse(local_server_mod.get_abovevtt_bridge_status(now_ms=t0)["aboveVttConnected"])

        # Heartbeat from VTT poller marks bridge connected
        empty_poll = local_server_mod.claim_abovevtt_commands(0, touch_heartbeat=True, now_ms=t0 + 100)
        self.assertEqual(empty_poll["commands"], [])
        self.assertTrue(empty_poll["aboveVttConnected"])

        # Queue two commands while connected
        enq = local_server_mod.enqueue_abovevtt_commands(
            [
                {"rollSpec": {"name": "Ray of Frost", "kind": "spell_attack", "attackBonus": 9}, "part": "tohit"},
                {"rollSpec": {"name": "Ray of Frost", "kind": "spell_attack", "damageFormula": "2d8"}, "part": "damage"},
            ],
            now_ms=t0 + 200,
        )
        self.assertEqual(enq["queued"], 2)
        self.assertTrue(enq["aboveVttConnected"])

        # First claim gets both commands; second claim at same/old since gets none (single-delivery)
        claimed1 = local_server_mod.claim_abovevtt_commands(0, touch_heartbeat=True, now_ms=t0 + 300)
        self.assertEqual(len(claimed1["commands"]), 2)
        claimed2 = local_server_mod.claim_abovevtt_commands(0, touch_heartbeat=True, now_ms=t0 + 400)
        self.assertEqual(claimed2["commands"], [])

        # Stale commands expire before claim
        local_server_mod.enqueue_abovevtt_commands(
            [{"rollSpec": {"name": "Fireball", "kind": "spell_save"}, "part": "damage"}],
            now_ms=t0 + 500,
        )
        claimed_expired = local_server_mod.claim_abovevtt_commands(
            0, touch_heartbeat=True, max_age_ms=30000, now_ms=t0 + 45000
        )
        self.assertEqual(claimed_expired["commands"], [])


if __name__ == "__main__":
    unittest.main()
