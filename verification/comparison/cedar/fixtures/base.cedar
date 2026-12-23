forbid (
  principal in Group::"approvers-A",
  action == Action::"approve",
  resource in Workspace::"A"
)
unless { resource has hold && resource.hold == false };

permit (
  principal in Group::"approvers-A",
  action == Action::"approve",
  resource in Workspace::"A"
)
when {
  principal has approvalLimit &&
  resource has amount &&
  resource.amount <= principal.approvalLimit
};
