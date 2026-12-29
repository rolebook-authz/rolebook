import { AbilityBuilder, createMongoAbility } from "@casl/ability";

export function defineAbilityFor(user) {
	const { can, cannot, build } = new AbilityBuilder(createMongoAbility);
	can("approve", "Invoice", { amount: { $exists: true, $lte: user.approvalLimit } });
	cannot("approve", "Invoice", { hold: { $ne: false } });
	return build();
}
