import {Utils} from "../utilities/utils.js";
import {AttackHandler} from "../actions/attack.js";
import {renderTemplate} from "../utilities/compat.js";
import {
	ACTOR_TYPES,
	ATTRIBUTES,
	HIT_TYPE,
	ATTRIBUTE_MIN,
	ATTRIBUTE_MAX_ROLLED,
	ATTRIBUTE_MAX_FLAT,
	BALLAST_MIN,
	BALLAST_MAX
} from "../constants.js";

import {Grid} from "../grid/grid-base.js";
import {ItemsManager} from "./items-manager.js";
import {
	//ATTRIBUTE_ONLY_CONDITIONS,
	findConditionFromStatus,
	NUMBERED_CONDITIONS,
	CONDITIONS
} from "../conditions/conditions.js";

/**
 * Extend the base Actor document to support attributes and groups with a custom template creation dialog.
 * @extends {Actor}
 */
export class HLMActor extends Actor {
	/** @inheritdoc */
	prepareDerivedData() {
		super.prepareDerivedData();
		if (this.getFlag("fathomlessgears", "interactiveGrid")) {
			this.grid = new Grid(this.system.grid);
			this.grid.actor = this;
		}
		const items = this.itemTypes;

		const internals = items.internal_pc.concat(items.internal_npc);
		internals.forEach((internal) => {
			internal.description_text = internal.getInternalDescriptionText();
		});

		const attackItems = items.internal_pc
			.concat(items.internal_npc)
			.concat(items.maneuver)
			.concat(items.deep_word);
		attackItems.forEach((item) => {
			if (item.system.attack) {
				item.system.attack.damageDescription =
					item.getDamageDescription(this);
				item.system.attack.damageNumber = item.getDamageNumber(this);
			}
		});

		this.itemsManager = new ItemsManager(this);

		this.queuedEffects = [];

		this.system.attributes.ballast = this.calculateBallast();

		//Conditions are applied above in calculateBallast if isOwner is true
		if (!this.isOwner) {
			this.applyConditions();
		}
	}

	/** @inheritdoc */
	_onCreate(data, options, userId) {
		super._onCreate(data, options, userId);
		if (game.user._id == userId) {
			this.setFlag("fathomlessgears", "initialised", false);

			if (this.type == ACTOR_TYPES.fish) {
				//Initialise scanning state
				const flag = this.getFlag("fathomlessgears", "scanned");
				if (flag == null || flag == undefined) {
					this.setFlag("fathomlessgears", "scanned", false);
				}

				//Default fish to None permissions
				let ownership = foundry.utils.deepClone(this.ownership);
				ownership["default"] = 0;
				this.update({ownership});
			} else if (this.type == ACTOR_TYPES.fisher) {
				if (!this.system.gridType) {
					this.itemsManager = new ItemsManager(this);
					Utils.getGridFromSize("Fisher").then((grid) => {
						this.itemsManager.applyGrid(grid);
					});
				}

				//Default fishers to Observer permission
				let ownership = foundry.utils.deepClone(this.ownership);
				ownership["default"] = 2;
				this.update({ownership});

				//Set token to Linked
				this.update({"prototypeToken.actorLink": true});
			}
		}
	}

	/** @inheritdoc */
	async update(data, options) {
		for (const [key, value] of Object.entries(data)) {
			if (key == "system.attributes") {
				//All attributes
				this._recalculateAttributes(value);
			} else if (key.indexOf("system.attributes") > -1) {
				//One attribute
				data[key] = this._recalculateAttribute(value);
			} else if (key == "system") {
				//Generic system object
				this._recalculateAttributes(value?.attributes);
				//A live model casts to its stored source, which drops changes made in place
				if (value instanceof foundry.abstract.DataModel) {
					data[key] = value.toObject(false);
				}
			}
		}
		const result = await super.update(data, options);
		await this.applyConditions();
		return result;
	}

	//The two helpers below are not #private: update() can run from the base constructor
	//(prepareDerivedData), before a subclass's private methods are installed.
	/**
	 * Recalculate every attribute in an object of attributes, in place
	 * @param {object} attributes Attribute data keyed by attribute, may be missing
	 */
	_recalculateAttributes(attributes) {
		if (!attributes || typeof attributes != "object") return;
		for (const [attrKey, attrData] of Object.entries(attributes)) {
			attributes[attrKey] = this._recalculateAttribute(attrData);
		}
	}

	/**
	 * Strip condition modifiers from one attribute and recalculate it. Partial data
	 * (such as a sheet submission) is returned unchanged.
	 * @param {object} attrData Data for one attribute
	 * @returns The recalculated attribute, or the original value if it is incomplete
	 */
	_recalculateAttribute(attrData) {
		const standard = attrData?.values?.standard;
		if (
			!Array.isArray(standard?.additions) ||
			typeof standard.base != "number"
		)
			return attrData;
		//Callers add AttributeElement instances, which the schema would cast to {}
		standard.additions = standard.additions
			.filter((mod) => mod.type != "condition")
			.map((mod) => ({...mod}));
		if (Array.isArray(attrData.values.bonus)) {
			attrData.values.bonus = attrData.values.bonus.map((mod) => ({
				...mod
			}));
		}
		return this.calculateAttributeData(attrData);
	}

	/**
	 * The other half of an unlinked fish and its ballast token, which are separate actors
	 * that share their conditions
	 * @returns {HLMActor|null} The paired actor, or null if there is none
	 */
	getPairedActor() {
		const original = this.getFlag(
			"fathomlessgears",
			"originalActorReference"
		);
		const paired = fromUuidSync(
			original ?? this.getFlag("fathomlessgears", "ballastActorReference")
		);
		if (!paired || paired.token?.parent !== this.token?.parent) return null;
		//A copied fish token keeps the reference to the first fish's ballast token
		if (
			!original &&
			paired.getFlag("fathomlessgears", "originalActorReference") !==
				this.uuid
		) {
			return null;
		}
		return paired;
	}

	/**
	 * Copy one changed condition to the paired actor. Called on every client, and acts on
	 * one: that of the user who made the change, or the active GM if that user cannot edit
	 * the paired actor.
	 * @param {string} status The condition's status id
	 * @param {object} options The database operation that made the change
	 * @param {string} userId The user who made the change
	 */
	transferEffect(status, options, userId) {
		const paired = this.getPairedActor();
		//A change copied from the paired actor must not be sent back to it
		if (!paired || options.fathomlessgears?.copiedFrom === paired.uuid)
			return;
		let user = game.users.get(userId);
		if (!user || !paired.testUserPermission(user, "OWNER")) {
			user = game.users.activeGM;
		}
		if (user?.id !== game.user.id) return;
		this.queueEffectTransfer(paired, [status]);
	}

	/**
	 * Make the paired actor's conditions match this one's
	 */
	async transferAllEffects() {
		const paired = this.getPairedActor();
		if (!paired) return;
		const statuses = [...this.effects, ...paired.effects].map(
			(effect) => effect.statuses.values().next().value
		);
		await this.queueEffectTransfer(paired, new Set(statuses));
	}

	/**
	 * Transfers between two actors run one at a time, in the order the changes were made
	 */
	queueEffectTransfer(paired, statuses) {
		//Both actors use the original's queue
		const original = this.getFlag(
			"fathomlessgears",
			"originalActorReference"
		)
			? paired
			: this;
		const previous = original.effectTransfers ?? Promise.resolve();
		original.effectTransfers = previous.then(async () => {
			for (const status of statuses) {
				try {
					await this._matchPairedEffect(paired, status);
				} catch (error) {
					console.error(error);
				}
			}
		});
		return original.effectTransfers;
	}

	/**
	 * Create, update or delete one condition on the paired actor to match this actor's
	 * current state, which may have moved on since the change that asked for this
	 */
	async _matchPairedEffect(paired, status) {
		//The ballast condition belongs to the ballast token only
		if (!status || status == "ballast") return;
		const find = (actor) =>
			actor.effects.filter(
				(effect) => effect.statuses.values().next().value == status
			);
		const [source] = find(this);
		//The same condition added to both tokens at once leaves a duplicate, removed when
		//it next changes on the other one
		const [target, ...duplicates] = find(paired);
		const operation = {
			parent: paired,
			fathomlessgears: {copiedFrom: this.uuid}
		};
		const surplus = source ? duplicates : find(paired);
		if (surplus.length > 0) {
			await ActiveEffect.implementation.deleteDocuments(
				surplus.map((effect) => effect.id),
				{...operation}
			);
		}
		if (!source) return;
		if (!target) {
			const data = source.toObject();
			delete data._id;
			await ActiveEffect.implementation.create(data, operation);
			return;
		}
		const changes = {};
		if (target.disabled != source.disabled) {
			changes.disabled = source.disabled;
		}
		const counter = source.flags.statuscounter;
		if (
			counter &&
			!foundry.utils.isEmpty(
				foundry.utils.diffObject(
					target.flags.statuscounter ?? {},
					counter
				)
			)
		) {
			changes["flags.statuscounter"] = foundry.utils.deepClone(counter);
		}
		if (!foundry.utils.isEmpty(changes)) {
			await target.update(changes, operation);
		}
	}

	async getPairedTokenValue(targetEffect) {
		let thisIsBallast = Boolean(
			this.getFlag("fathomlessgears", "originalActorReference")
		);
		let pairedActorId = thisIsBallast
			? this.getFlag("fathomlessgears", "originalActorReference")
			: this.getFlag("fathomlessgears", "ballastActorReference");
		let pairedActor = fromUuidSync(pairedActorId);
		if (!pairedActor) return;
		let pairedEffects = pairedActor.appliedEffects;
		let matchingEffect = pairedEffects.find(
			(effect) => effect.name == targetEffect.name
		);
		if (!matchingEffect) return;
		return matchingEffect.getCounterValue();
	}

	async applyConditions() {
		if (!game.availableConditionItems) {
			console.log("Conditions not ready yet");
			return;
		}
		if (!this.itemsManager) {
			this.itemsManager = new ItemsManager(this);
		}

		if (!this.updatingConditions && game.availableConditionItems) {
			this.updatingConditions = true;
			this.attributesWithConditions = null;
			if (foundry.utils.isNewerVersion(game.version, 12)) {
				let attrs = this.toObject().system.attributes;
				this.attributesWithConditions = attrs;
			} else {
				this.attributesWithConditions = foundry.utils.deepClone(
					this.system.attributes
				);
			}

			try {
				const conditionNames = [];
				let effectArray = this.effects.contents;
				for (let activeEffect of effectArray) {
					let conditionName = activeEffect.statuses
						.values()
						.next().value;
					conditionNames.push(conditionName);

					if (
						NUMBERED_CONDITIONS.includes(conditionName) &&
						!activeEffect.hasCounterFlag()
					) {
						//Wait for the value to be saved
						await new Promise((resolve) =>
							setTimeout(resolve, 500)
						);
						activeEffect = fromUuidSync(activeEffect.uuid);
						//Removed while waiting
						if (!activeEffect) continue;
					}
					if (
						Array.from(
							game.availableConditionItems?.keys()
						).includes(conditionName)
					) {
						await this.applySingleActiveEffect(activeEffect);
					}
				}

				this.updatingConditions = false;

				setTimeout(() => {
					Utils.rerenderOpenApps(this);
				}, 100);
				if (this.queueApply) {
					this.queueApply = false;
					await this.applyConditions();
				}
			} catch (error) {
				console.error(error);
				this.updatingConditions = false;
			}
		} else {
			this.queueApply = true;
		}
	}

	async applySingleActiveEffect(activeEffect) {
		if (this.queuedEffects.includes(activeEffect.name)) return;
		//A condition added without a counter counts as 1
		const counterValue =
			activeEffect.getCounterValue() ??
			(await this.getPairedTokenValue(activeEffect)) ??
			1;

		const effectValue = Math.max(Math.min(counterValue, 3), -3);

		const statusName = activeEffect.statuses.values().next().value;
		const templateCondition = await findConditionFromStatus(statusName);
		templateCondition.system.value = effectValue;
		await this.itemsManager.updateCondition(templateCondition);
	}

	/**
	 * Get the numerical value of a condition
	 * @param {str} conditionName Name of the condition
	 * @returns number
	 */
	getConditionValue(conditionName) {
		const condition = this.effects.getName(
			game.i18n.localize(`CONDITIONS.${conditionName}`)
		);
		if (!condition) return 0;
		return condition.getCounterValue() || 0;
	}

	getConditionItem(conditionName) {
		let targetCondition = null;
		this.itemTypes.condition.forEach((existingCondition) => {
			if (conditionName == existingCondition.name) {
				targetCondition = existingCondition;
			}
		});
		return targetCondition;
	}

	async locationHitMessage() {
		const locationResult = await AttackHandler.rollHitLocation(this);
		if (locationResult) {
			const displayString =
				await AttackHandler.generateLocationDisplay(locationResult);
			game.tagHandler.createChatMessage(displayString, this);
		}
	}

	/**
	 * Evaluate totals for all attributes & save results
	 */
	async calculateAttributeTotals(updateSource = true) {
		const updateData = {};
		Object.keys(this.system.attributes).forEach((key) => {
			updateData[key] = this.calculateSingleAttribute(key);
		});
		await this.applyConditions();
		if (this._id && updateSource) {
			await this.update({"system.attributes": updateData});
		}
	}

	/**
	 * Calculate the total value of a chosen attribute
	 * @param {ATTRIBUTE} key Attribute to calculate
	 * @returns none
	 */
	calculateSingleAttribute(key) {
		if (key == "ballast") {
			let result = this.calculateBallast();
			return result;
		}
		return this.calculateAttributeData(this.system.attributes[key]);
	}

	calculateAttributeData(attr) {
		if (attr.key == "ballast") {
			let result = this.calculateBallastData(attr);
			return result;
		}

		let total = 0;
		total = attr.values.standard.base;
		attr.values.standard.additions.forEach((val) => {
			total += val.value;
		});
		if (total < ATTRIBUTE_MIN) total = ATTRIBUTE_MIN;
		const applyAttributeMaxRolled = [
			ATTRIBUTES.close,
			ATTRIBUTES.far,
			ATTRIBUTES.power,
			ATTRIBUTES.speed
		];
		if (
			applyAttributeMaxRolled.includes(attr.key) &&
			total > ATTRIBUTE_MAX_ROLLED
		)
			total = ATTRIBUTE_MAX_ROLLED;
		if (Utils.isDefenceAttribute(attr.key) && total > ATTRIBUTE_MAX_FLAT)
			total = ATTRIBUTE_MAX_FLAT;
		if (attr.values.bonus) {
			attr.values.bonus.forEach((val) => {
				total += val.value;
			});
		}

		attr.total = total;
		//this.applyConditions();
		return attr;
	}

	/**
	 * Change the base attribute value
	 * @param {string} attributeKey The attribute to change
	 * @param {int} value The new value
	 * @returns true if the change was successful, false if the attribute key is not valid
	 */
	setBaseAttributeValue(attributeKey, value) {
		if (!Utils.isAttribute(attributeKey)) return false;
		const targetAttribute = this.system.attributes[attributeKey];
		targetAttribute.values.standard.base = value;
		this.calculateSingleAttribute(attributeKey);
		return true;
	}

	/**
	 * Apply a (standard) modifier to an attribute
	 * @param {ATTRIBUTE} key The attribute to add the modifier to
	 * @param {AttributeElement} modifier The modifier to add
	 */
	addAttributeModifier(key, modifier) {
		const targetAttribute = this.system.attributes[key];
		targetAttribute.values.standard.additions.push(modifier);
		this.calculateSingleAttribute(key);
	}

	/**
	 * Removes an attribute modifier, if it exists
	 * @param {ATTRIBUTE} key The attribute to modify
	 * @param {string} source The id of the modifier to remove (usually the id of the object that created it)
	 */
	removeAttributeModifier(key, source) {
		const targetAttribute = this.system.attributes[key];
		let delIndex = -1;
		let index = 0;
		targetAttribute.values.standard.additions.forEach((modifier) => {
			if (modifier.source == source) {
				delIndex = index;
			}
			index += 1;
		});
		if (delIndex >= 0) {
			targetAttribute.values.standard.additions.splice(delIndex, 1);
			this.calculateSingleAttribute(key);
			return true;
		} else {
			console.log(`Could not find modifier ${source}`);
			return false;
		}
	}

	/**
	 * Change the current & maximum values of a resource
	 * @param {string} resourceKey The resource to modify
	 * @param {int} value The value change to apply
	 * @returns True if the change was successful, False if the key is not a resource
	 */
	modifyResourceValue(resourceKey, value) {
		if (!Utils.isResource(resourceKey)) return false;
		this.system.resources[resourceKey].value += value;
		this.system.resources[resourceKey].max += value;
		if (this.system.resources[resourceKey].value < 0)
			this.system.resources[resourceKey].value = 0;
		if (this.system.resources[resourceKey].max < 0)
			this.system.resources[resourceKey].max = 0;
		return true;
	}

	/**
	 * Compute the actor's ballast value
	 */
	calculateBallast() {
		const ballast = this.calculateBallastData(
			this.system.attributes.ballast
		);
		this.system.attributes.ballast = ballast;
		//Foundry prepares a temporary actor with no id before creating the real one
		if (this.isOwner && this.id) {
			this.update({
				"system.attributes.ballast": this.system.attributes.ballast
			}).then(() => {
				this.applyConditions();
			});
		}

		return ballast;
	}

	async calculateBallastAsync() {
		const ballast = this.calculateBallastData(
			this.system.attributes.ballast
		);
		this.system.attributes.ballast = ballast;
		await this.update({
			"system.attributes.ballast": this.system.attributes.ballast
		});
		await this.applyConditions();
	}

	calculateBallastData(ballast) {
		const weight = this.system.attributes.weight;

		//Calculate ballast weight from standard values only
		//Homebrew ballast modifications can be done via the ballast custom mods
		let weightTotal = weight.values.standard.base;
		weight.values.standard.additions.forEach((element) => {
			weightTotal += element.value;
		});
		const weightBallast = Math.floor(weightTotal / 5);

		ballast.values.standard.weight = weightBallast;
		let ballastMods = 0;
		ballast.values.standard.additions.forEach((element) => {
			ballastMods += element.value;
		});
		ballast.total = ballast.values.standard.base + weightBallast;

		if (ballast.total < BALLAST_MIN) ballast.total = BALLAST_MIN;
		if (ballast.total > BALLAST_MAX) ballast.total = BALLAST_MAX;

		ballast.total = ballast.total + ballastMods + ballast.values.custom;
		return ballast;
	}

	/**
	 * Send this actor's flat attributes to the chat log
	 */
	async shareFrameAbility() {
		const frame = this.itemTypes.frame_pc[0];
		frame.postToChat(this);
	}

	/**
	 * Posts the chat message associated with an internal
	 * @param {string} uuid The ID of the internal
	 */
	async postItem(uuid) {
		const item = this.items.get(uuid);
		item.postToChat(this);
	}

	/**
	 * Make an attack with an internal, and post the attack result to the chat
	 * @param {string} uuid The ID of the internal
	 * @param {ATTRIBUTE} attackKey The attacking attribute
	 * @param {int} totalDieCount Number of dice to roll
	 * @param {int} totalFlat Total flat bonus to the roll
	 * @param {COVER_STATE} cover Whether or not this attack is affected by cover
	 */
	async triggerRolledItem(rollParams) {
		const internal = this.items.get(rollParams.internalId);
		const rollOutput = await game.rollHandler.rollTargeted(rollParams);
		let displayString = await renderTemplate(
			"systems/fathomlessgears/templates/messages/internal.html",
			{
				internal: internal,
				minor_text: internal.getItemDescriptionText(),
				major_text_formatted: rollOutput.text,
				showDamage: rollOutput.result != HIT_TYPE.miss,
				damageText: game.i18n.localize("INTERNALS.damage"),
				marbleText: game.i18n.localize("INTERNALS.marbles")
			}
		);

		let tags = internal.getRollableTags();
		let tagsCopy = [];
		if (tags.length > 0) {
			tags.forEach((tag) => {
				let newTag = tag.toObject();
				if (tag.system.roll.success === null) {
					const matchingTag = internal.system.tags.find(
						(internalTag) =>
							Utils.toLowerHyphen(internalTag.name) ==
							Utils.toLowerHyphen(tag.name)
					);
					newTag.system.roll.success = matchingTag.value;
				}
				newTag.system.roll.name = newTag.name;
				newTag.rollspecs = JSON.stringify(newTag.system.roll);
				tagsCopy.push(newTag);
			});
			let tagButtonHtml = await renderTemplate(
				"systems/fathomlessgears/templates/partials/tag-buttons.html",
				{
					tags: tagsCopy
				}
			);
			displayString = displayString.concat(tagButtonHtml);
		}
		game.tagHandler.createChatMessage(displayString, this);
	}

	/**
	 * Switch this actor from interactive to image grid
	 */
	async removeInteractiveGrid() {
		let targetGridString =
			"systems/fathomlessgears/assets/blank-grid-fish.JPG";
		if (this.type == ACTOR_TYPES.fisher) {
			targetGridString = "systems/fathomlessgears/assets/blank-grid.jpg";
		}
		//One update: without the flag, the sheet uses system.grid as an image path
		await this.update({
			"system.grid": targetGridString,
			"flags.fathomlessgears.interactiveGrid": false
		});
		this.grid = null;
	}

	/**
	 * Remove this actor's interactive grid, then add a new internal
	 * @param {bool} proceed Take the action or no?
	 * @param {Object} args {internal: HLMInternal, actor: HLMActor}
	 */
	async applyInternalDeactivateGrid(proceed, args) {
		if (proceed) {
			await args.actor.itemsManager.queueChange(async () => {
				await args.actor.removeInteractiveGrid();
				await args.actor.itemsManager.applyInternal(args.internal);
			});
		}
	}

	/**
	 * Remove this actor's interactive grid, then remove an internal
	 * @param {bool} proceed Take the action or no?
	 * @param {Object} args {uuid: str, actor: HLMActor}
	 */
	async removeInternalDeactivateGrid(proceed, args) {
		if (proceed) {
			await args.actor.itemsManager.queueChange(async () => {
				await args.actor.removeInteractiveGrid();
				await args.actor.itemsManager._removeItem(args.uuid);
			});
		}
	}

	/**
	 * Assigns an initialised grid to this actor
	 * @param {Grid} gridObject The initialised grid for this actor
	 */
	async assignInteractiveGrid(gridObject) {
		this.grid = gridObject;
		//One update: without the flag, the sheet uses system.grid as an image path
		await this.update({
			"system.grid": gridObject.toJson(),
			"flags.fathomlessgears.interactiveGrid": true
		});
	}

	/**
	 * Get a list of users that have Observer or Owner permissions on this actor
	 * @returns a list of users
	 */
	async getObservers() {
		const observers = await game.users.filter((user) => {
			const isOwner = this.testUserPermission(
				user,
				CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER
			);
			const isObserver = this.testUserPermission(
				user,
				CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER
			);
			return isOwner || isObserver;
		});
		return observers;
	}

	async breakInternalMessage(internal) {
		const isBroken = await internal.isBroken();
		ChatMessage.create({
			whisper: await this.getObservers(),
			content: `${this.name}'s ${internal.name} ${
				isBroken ? "breaks!" : "is repaired"
			}`
		});
	}

	/**
	 * Toggle the scan state for this actor
	 * Written by VoidPhoenix, used with permission (thanks!)
	 */
	async toggleScan() {
		if (this.type != ACTOR_TYPES.fish) {
			return false;
		}
		const scanned = !(await this.getFlag("fathomlessgears", "scanned"));
		this.setFlag("fathomlessgears", "scanned", scanned);
		let ownership = foundry.utils.deepClone(this.ownership);
		ownership["default"] = scanned ? 2 : 0;
		await this.update({ownership});

		// Print the result to chat.
		let message = `<div style="display: flex; flex-direction: column; align-items: center;">
			<img src="${this.img}" style="border:none; max-height: 150px;"/>
			<div style="font-size: 16px;">Scan data available!</div>
		</div>`;
		if (!scanned) {
			message = `<div style="display: flex; flex-direction: column; align-items: center;">
				<div style="font-size: 16px; font-style: italic;">Scan revoked</div>
			</div>`;
		}

		// Send to chat

		game.tagHandler.createChatMessage(message, this);
	}

	/**
	 * Get a string reflecting whether this actor is scanned or not
	 * @returns str
	 */
	async getScanText() {
		if (await this.getFlag("fathomlessgears", "scanned")) {
			return game.i18n.localize("SHEET.scantrue");
		} else {
			return game.i18n.localize("SHEET.scanfalse");
		}
	}

	/**
	 * Declare a scan action
	 * @returns False if this action is invalid (this actor is a fish or there are no targeted actors)
	 */
	async scanTarget() {
		if (this.type == ACTOR_TYPES.fish) return false;
		const targetSet = game.user.targets;
		if (targetSet.size < 1) {
			//TODO allow choosing target afterwards
			ui.notifications.info(game.i18n.localize("MESSAGE.scannotarget"));
			return false;
		} else {
			const target = targetSet.values().next().value;
			const content = `<p class="message-text-only">${game.i18n
				.localize("MESSAGE.scantarget")
				.replace("_ACTOR_NAME_", this.name)
				.replace("_TARGET_NAME_", target.name)}</p>`;
			game.tagHandler.createChatMessage(content, this);
		}
	}

	updateDefaultTokenSize(size) {
		this.update({
			"prototypeToken.height": size,
			"prototypeToken.width": size
		});
	}

	getBallastTokens() {
		let result = this.getActiveTokens(true, true).filter(
			(t) => t.flags.fathomlessgears?.ballastToken
		);
		if (result.length == 0) {
			let pairedActor = fromUuidSync(
				this.getFlag("fathomlessgears", "ballastActorReference")
			);
			result = pairedActor?.getBallastTokens();
			// const allTokens = this.getActiveTokens(true, true);
			// result = allTokens.map(
			// 	(baseToken) =>
			// 		canvas.tokens.get(
			// 			baseToken.flags.fathomlessgears?.ballastTokenReference
			// 		).document
			// );
		}
		return result;
	}

	getNonBallastTokens() {
		let result = this.getActiveTokens(true, true).filter((t) => {
			return !(t.flags.fathomlessgears?.ballastToken == true);
		});
		if (result.length == 0) {
			let pairedActor = fromUuidSync(
				this.getFlag("fathomlessgears", "originalActorReference")
			);
			result = pairedActor?.getNonBallastTokens();
			// const allTokens = this.getActiveTokens(true, true);
			// result = allTokens.map(
			// 	(baseToken) =>
			// 		canvas.tokens.get(
			// 			baseToken.flags.fathomlessgears?.originalTokenReference
			// 		).document
			// );
		}
		return result;
	}

	async removeFocused() {
		const currentFocus = this.effects.find((effect) =>
			effect.statuses.has(CONDITIONS.focused)
		);
		if (currentFocus) {
			await this.toggleStatusEffect(CONDITIONS.focused, {active: false});
		}
	}

	getRepairRequirements() {
		if (this.type == ACTOR_TYPES.fish) return null;
		const spaces = this.grid.calculateDamaged();
		const repair =
			this.system.resources.repair.max -
			this.system.resources.repair.value;
		return {
			damagedSpaces: spaces,
			missingRepairKits: repair
		};
	}
}
