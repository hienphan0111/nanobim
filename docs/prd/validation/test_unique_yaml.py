"""Regression checks for route uniqueness at the YAML input boundary."""

import unittest

import yaml

from unique_yaml import load_contract_yaml


class RouteUniquenessTests(unittest.TestCase):
    def test_same_route_in_separate_boundaries_is_allowed(self):
        shared = load_contract_yaml("paths:\n  /viewpoints:\n    post: {operationId: createViewpoint}\n")
        local = load_contract_yaml("paths:\n  /viewpoints:\n    post: {operationId: captureViewpoint}\n")
        self.assertEqual(shared["paths"]["/viewpoints"]["post"]["operationId"], "createViewpoint")
        self.assertEqual(local["paths"]["/viewpoints"]["post"]["operationId"], "captureViewpoint")

    def test_duplicate_path_in_one_boundary_is_rejected(self):
        with self.assertRaisesRegex(yaml.constructor.ConstructorError, "duplicate key: /viewpoints"):
            load_contract_yaml("paths:\n  /viewpoints:\n    post: {}\n  /viewpoints:\n    post: {}\n")

    def test_duplicate_method_in_one_path_is_rejected(self):
        with self.assertRaisesRegex(yaml.constructor.ConstructorError, "duplicate key: post"):
            load_contract_yaml("paths:\n  /viewpoints:\n    post: {}\n    post: {}\n")

    def test_distinct_methods_in_one_path_are_allowed(self):
        result = load_contract_yaml("paths:\n  /viewpoints:\n    post: {}\n    get: {}\n")
        self.assertEqual(set(result["paths"]["/viewpoints"]), {"post", "get"})


if __name__ == "__main__":
    unittest.main()
