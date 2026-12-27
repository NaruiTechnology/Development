import importlib.util
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
CANDIDATES = (
    os.path.join(_HERE, "vendor", "secretstore", "__init__.py"),
    os.path.abspath(os.path.join(_HERE, "..", "..", "..", "secretstore", "__init__.py")),
)


def load():
    """Return the secretstore module, importing it on first use."""
    module = sys.modules.get("secretstore")
    if module is not None:
        return module
    for candidate in CANDIDATES:
        if os.path.isfile(candidate):
            spec = importlib.util.spec_from_file_location(
                "secretstore", candidate,
                submodule_search_locations=[os.path.dirname(candidate)])
            module = importlib.util.module_from_spec(spec)
            sys.modules["secretstore"] = module
            spec.loader.exec_module(module)
            return module
    raise ImportError(
        "secretstore not found; looked in: {}. Rebuild the DeployWorkspace archive with "
        "buildCompiledDist.py".format(", ".join(CANDIDATES)))
