"""Run the experimental adapter against the local RPA's unchanged trajectory library."""
import sys
import types
from pathlib import Path

sys.path.insert(0, r'D:\店群自动化软件\worker')
import rpa

package = types.ModuleType('rpa.jushuitan')
package.__path__ = [str(Path(__file__).resolve().parent)]
sys.modules['rpa.jushuitan'] = package
from rpa.jushuitan.probe import serve
serve()
