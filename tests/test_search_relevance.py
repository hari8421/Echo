import unittest

from echo_agent.research import SearchResult, _relevant_result, _search_terms


class SearchRelevanceTests(unittest.TestCase):
    def test_hyphenated_terms_are_kept_and_years_dropped(self):
        terms = _search_terms("H-1B visa lottery dates 2026 India")
        self.assertIn("h1b", terms)
        self.assertIn("visa", terms)
        self.assertNotIn("2026", terms)

    def test_irrelevant_letter_results_are_rejected(self):
        terms = _search_terms("H-1B visa lottery dates 2026 India")
        junk = SearchResult(
            title="h - Wiktionary, the free dictionary",
            url="https://en.m.wiktionary.org/wiki/h",
            snippet="Nov 12, 2026 · Letter edit h",
        )
        good = SearchResult(
            title="H-1B Electronic Registration Process",
            url="https://uscis.gov/h-1b-registration",
            snippet="Registration dates for H-1B visas.",
        )
        self.assertFalse(_relevant_result(junk, terms))
        self.assertTrue(_relevant_result(good, terms))


if __name__ == "__main__":
    unittest.main()
