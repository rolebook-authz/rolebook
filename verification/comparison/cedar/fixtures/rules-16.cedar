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

permit (
  principal in Group::"approvers-A",
  action == Action::"approve",
  resource in Workspace::"A"
)
when {
  resource has category && resource.category == "category-03" &&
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
  resource has category && resource.category == "category-04" &&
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
  resource has category && resource.category == "category-05" &&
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
  resource has category && resource.category == "category-06" &&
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
  resource has category && resource.category == "category-07" &&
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
  resource has category && resource.category == "category-08" &&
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
  resource has category && resource.category == "category-09" &&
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
  resource has category && resource.category == "category-10" &&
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
  resource has category && resource.category == "category-11" &&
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
  resource has category && resource.category == "category-12" &&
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
  resource has category && resource.category == "category-13" &&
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
  resource has category && resource.category == "category-14" &&
  principal has approvalLimit &&
  resource has amount &&
  resource.amount <= principal.approvalLimit
};
