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
  resource has category && resource.category == "category-00" &&
  principal has approvalLimit &&
  resource has amount &&
  resource.amount <= principal.approvalLimit
};

permit (
  principal in Group::"approvers-A",
  action == Action::"approve",
  resource in Workspace::"A"
)
when {
  resource has category && resource.category == "category-01" &&
  principal has approvalLimit &&
  resource has amount &&
  resource.amount <= principal.approvalLimit
};

permit (
  principal in Group::"approvers-A",
  action == Action::"approve",
  resource in Workspace::"A"
)
when {
  resource has category && resource.category == "category-02" &&
  principal has approvalLimit &&
  resource has amount &&
  resource.amount <= principal.approvalLimit
};
