forbid (
  principal in Group::"approvers",
  action == Action::"approve",
  resource is Invoice
)
when { resource.hold == true };

permit (
  principal in Group::"approvers",
  action == Action::"approve",
  resource is Invoice
)
when { resource.amount <= principal.approvalLimit };
