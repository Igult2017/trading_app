from strategies.vix1 import Vix1Strategy
from strategies.bx_sd import BXStrategy
# from strategies.px import PXStrategy
from core import strategy_registry

strategy_registry.register(Vix1Strategy())
strategy_registry.register(BXStrategy())
# PX — Chart Pattern Strategy (4HR/1HR patterns → 5M/1M entries). DISABLED — defects, will fix later.
# strategy_registry.register(PXStrategy())
