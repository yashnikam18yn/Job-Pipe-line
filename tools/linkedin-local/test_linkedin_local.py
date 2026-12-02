import unittest
from linkedin_local import filter_jobs, is_above_band, is_excluded, is_within_24h, parse_cards, parse_keywords


def card(ago, title="Java Developer", company="Acme &amp; Co", host="in"):
    return ('<li><a href="https://%s.linkedin.com/jobs/view/java-dev-123?trk=x"></a>'
            '<h3 class="base-search-card__title"> %s </h3><h4 class="base-search-card__subtitle"><a> %s </a></h4>'
            '<span class="job-search-card__location">Pune</span><time datetime="2026-12-01">%s</time></li>') % (host, title, company, ago)


class LinkedInLocalTests(unittest.TestCase):
    def test_parses_and_normalises(self):
        jobs = parse_cards(card("5 hours ago"))
        self.assertEqual(jobs[0]["url"], "https://www.linkedin.com/jobs/view/java-dev-123")
        self.assertEqual(jobs[0]["company"], "Acme & Co")

    def test_drops_old_postings(self):
        self.assertEqual(parse_cards(card("2 days ago")), [])
        self.assertFalse(is_within_24h("1 week ago"))
        self.assertTrue(is_within_24h("23 hours ago"))

    def test_senior_and_experience_cap(self):
        self.assertTrue(is_above_band("Tech Lead", ""))
        self.assertTrue(is_above_band("Java Developer", "6+ years", 5))
        self.assertFalse(is_above_band("Java Developer", "6+ years", 7))
        self.assertFalse(is_above_band("SDE 2", "3-5 years"))

    def test_employer_and_excluded(self):
        for c in ["Dassault Systemes", "SOLIDWORKS", "Medidata", "BIOVIA"]:
            self.assertTrue(is_excluded(c))
        self.assertTrue(is_excluded("Globex Corp", ["globex"]))
        self.assertFalse(is_excluded("Initech"))

    def test_filter_dedupes(self):
        jobs = parse_cards(card("1 hour ago") + card("1 hour ago", host="uk") + card("1 hour ago", title="Principal Engineer"))
        self.assertEqual(len(filter_jobs(jobs)), 1)

    def test_keywords_keep_multiword_roles(self):
        self.assertEqual(parse_keywords("Java Backend Developer, spring boot\njava backend developer"), ["Java Backend Developer", "spring boot"])


if __name__ == "__main__":
    unittest.main()
