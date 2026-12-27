from .executeShellCommand_state import executeShellCommand_state


class buildDistribution_state(executeShellCommand_state):
    def __init__(self, parent):
        super(buildDistribution_state, self).__init__(parent)
